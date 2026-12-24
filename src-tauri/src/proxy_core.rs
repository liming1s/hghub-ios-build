//! 线路内核（sing-box）管理：
//! - 安卓 / 桌面：sing-box 二进制子进程（安卓从 nativeLibraryDir 执行 libsingbox.so）
//! - iOS：gomobile 绑定的静态库 ProxyCore.framework（进程内启动，无需子进程）
use serde_json::{json, Value};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};

#[cfg(not(target_os = "ios"))]
use std::fs::{File, OpenOptions};
#[cfg(not(target_os = "ios"))]
use std::io::{Read, Seek, SeekFrom};
#[cfg(not(target_os = "ios"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "ios"))]
use std::process::{Child, Command, Stdio};
#[cfg(not(target_os = "ios"))]
use std::sync::Mutex;
#[cfg(not(target_os = "ios"))]
use tauri::Manager;

pub const PROXY_PORT: u16 = 7890;

#[cfg(not(target_os = "ios"))]
#[derive(Default)]
pub struct ProxyCore {
    child: Mutex<Option<Child>>,
}

#[cfg(target_os = "ios")]
#[derive(Default)]
pub struct ProxyCore;

fn port_open_on(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn valid_config(config: &str) -> Result<(), String> {
    let parsed: Value =
        serde_json::from_str(config).map_err(|_| "线路配置不是有效的 JSON".to_string())?;
    if parsed
        .get("outbounds")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true)
    {
        return Err("线路配置缺少 outbounds".into());
    }
    Ok(())
}

/* ============================ Android / desktop ============================ */

#[cfg(not(target_os = "ios"))]
mod native {
    use super::*;

    fn core_dir(app: &AppHandle) -> Result<PathBuf, String> {
        let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let dir = base.join("proxycore");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }

    #[cfg(target_os = "android")]
    fn android_native_lib_dir() -> Result<PathBuf, String> {
        use jni::objects::{JObject, JString};
        let context = ndk_context::android_context();
        let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }.map_err(|e| e.to_string())?;
        let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
        let result = (|| -> jni::errors::Result<String> {
            let ctx = unsafe { JObject::from_raw(context.context() as jni::sys::jobject) };
            let info = env
                .call_method(&ctx, "getApplicationInfo", "()Landroid/content/pm/ApplicationInfo;", &[])?
                .l()?;
            let dir = env.get_field(&info, "nativeLibraryDir", "Ljava/lang/String;")?.l()?;
            if dir.is_null() {
                return Ok(String::new());
            }
            Ok(env.get_string(&JString::from(dir))?.into())
        })();
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        let dir = result.map_err(|e| format!("读取 nativeLibraryDir 失败：{e}"))?;
        if dir.is_empty() {
            return Err("nativeLibraryDir 为空".into());
        }
        Ok(PathBuf::from(dir))
    }

    fn core_binary(app: &AppHandle) -> Result<PathBuf, String> {
        #[cfg(target_os = "android")]
        {
            let _ = app;
            let dir = android_native_lib_dir()?;
            let path = dir.join("libsingbox.so");
            if path.exists() {
                return Ok(path);
            }
            return Err(format!("没有找到线路内核：{}", path.display()));
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = app;
            if let Ok(value) = std::env::var("HGHUB_SINGBOX") {
                let path = PathBuf::from(value);
                if path.exists() {
                    return Ok(path);
                }
            }
            Err("当前平台未集成线路内核".to_string())
        }
    }

    fn log_tail_file(path: &Path, max: usize) -> String {
        let Ok(mut file) = File::open(path) else { return String::new(); };
        let Ok(meta) = file.metadata() else { return String::new(); };
        let start = meta.len().saturating_sub(max as u64);
        if file.seek(SeekFrom::Start(start)).is_err() {
            return String::new();
        }
        let mut buf = Vec::new();
        if file.read_to_end(&mut buf).is_err() {
            return String::new();
        }
        String::from_utf8_lossy(&buf).trim().to_string()
    }

    fn log_tail(dir: &Path, max: usize) -> String {
        log_tail_file(&dir.join("sing-box.log"), max)
    }

    fn stop_child(state: &ProxyCore) {
        let mut guard = state.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub async fn start(app: AppHandle, state: &State<'_, ProxyCore>, config: String) -> Result<Value, String> {
        stop_child(state);
        for _ in 0..20 {
            if !port_open_on(PROXY_PORT) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        let dir = core_dir(&app)?;
        let cfg_path = dir.join("sing-box.json");
        std::fs::write(&cfg_path, &config).map_err(|e| format!("保存线路配置失败：{e}"))?;

        let bin = core_binary(&app)?;
        let log_path = dir.join("sing-box.log");
        let out = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&log_path)
            .map_err(|e| format!("创建线路日志失败：{e}"))?;
        let err = out.try_clone().map_err(|e| e.to_string())?;

        let mut cmd = Command::new(&bin);
        cmd.arg("run")
            .arg("-c")
            .arg(&cfg_path)
            .current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err));
        let child = cmd.spawn().map_err(|e| format!("启动线路内核失败：{e}"))?;
        {
            let mut guard = state.child.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(child);
        }

        let start = Instant::now();
        loop {
            if port_open_on(PROXY_PORT) {
                break;
            }
            {
                let mut guard = state.child.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(ch) = guard.as_mut() {
                    if let Ok(Some(status)) = ch.try_wait() {
                        let tail = log_tail(&dir, 1200);
                        *guard = None;
                        return Err(format!("线路内核已退出（{status}）：{tail}"));
                    }
                }
            }
            if start.elapsed() > Duration::from_secs(8) {
                stop_child(state);
                return Err(format!("线路内核启动超时：{}", log_tail(&dir, 1200)));
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        Ok(json!({"ok": true, "port": PROXY_PORT}))
    }

    pub fn stop(state: &ProxyCore) -> Result<Value, String> {
        stop_child(state);
        Ok(json!({"ok": true}))
    }

    pub fn status(app: &AppHandle, state: &ProxyCore) -> Value {
        let mut alive = false;
        {
            let mut guard = state.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ch) = guard.as_mut() {
                match ch.try_wait() {
                    Ok(None) => alive = true,
                    _ => {
                        *guard = None;
                    }
                }
            }
        }
        let log = core_dir(app).map(|d| log_tail(&d, 600)).unwrap_or_default();
        json!({"alive": alive, "portOpen": port_open_on(PROXY_PORT), "log": log})
    }

    pub async fn test(app: &AppHandle, config: String, port: u16) -> Result<Value, String> {
        let dir = core_dir(app)?;
        let cfg_path = dir.join(format!("test-{port}.json"));
        let log_path = dir.join(format!("test-{port}.log"));
        std::fs::write(&cfg_path, &config).map_err(|e| format!("保存测试配置失败：{e}"))?;

        let bin = core_binary(app)?;
        let out = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&log_path)
            .map_err(|e| format!("创建测试日志失败：{e}"))?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        let mut cmd = Command::new(&bin);
        cmd.arg("run")
            .arg("-c")
            .arg(&cfg_path)
            .current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err));
        let mut child = cmd.spawn().map_err(|e| format!("启动线路内核失败：{e}"))?;

        let start = Instant::now();
        let mut ready = false;
        loop {
            if port_open_on(port) {
                ready = true;
                break;
            }
            if let Ok(Some(status)) = child.try_wait() {
                let tail = log_tail_file(&log_path, 700);
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&cfg_path);
                let _ = std::fs::remove_file(&log_path);
                return Ok(json!({"ok": false, "error": format!("内核已退出（{status}）：{tail}")}));
            }
            if start.elapsed() > Duration::from_secs(6) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        if !ready {
            let _ = child.kill();
            let _ = child.wait();
            let tail = log_tail_file(&log_path, 700);
            let _ = std::fs::remove_file(&cfg_path);
            let _ = std::fs::remove_file(&log_path);
            return Ok(json!({"ok": false, "error": format!("内核启动超时：{tail}")}));
        }

        let result = super::probe_through_socks(port).await;

        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_file(&cfg_path);
        let _ = std::fs::remove_file(&log_path);
        Ok(result)
    }
}

/* ================================== iOS ================================== */

#[cfg(target_os = "ios")]
mod ios {
    use super::*;
    use serde_json::{json, Value};
    use std::ffi::{c_char, c_void, CString};
    use std::path::PathBuf;
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};

    const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

    extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    type StartFn = unsafe extern "C" fn(i32, *mut *mut c_void) -> bool;
    type StopFn = unsafe extern "C" fn(i32);
    type RunningFn = unsafe extern "C" fn(i32) -> bool;

    struct Lib {
        start: StartFn,
        stop: StopFn,
        running: RunningFn,
    }
    unsafe impl Send for Lib {}
    unsafe impl Sync for Lib {}

    static LIB: OnceLock<Option<Lib>> = OnceLock::new();

    fn symbol(name: &str) -> Option<*mut c_void> {
        let c = CString::new(name).ok()?;
        let p = unsafe { dlsym(RTLD_DEFAULT, c.as_ptr()) };
        if p.is_null() { None } else { Some(p) }
    }

    fn lib() -> Option<&'static Lib> {
        LIB.get_or_init(|| {
            let start = ["IosproxyStart", "GoIosproxyStart", "GoIosProxyStart", "GoIOSProxyStart"]
                .iter()
                .find_map(|n| symbol(n))
                .map(|p| unsafe { std::mem::transmute::<*mut c_void, StartFn>(p) })?;
            let stop = ["IosproxyStop", "GoIosproxyStop", "GoIosProxyStop", "GoIOSProxyStop"]
                .iter()
                .find_map(|n| symbol(n))
                .map(|p| unsafe { std::mem::transmute::<*mut c_void, StopFn>(p) })?;
            let running = ["IosproxyRunning", "GoIosproxyRunning", "GoIosProxyRunning", "GoIOSProxyRunning"]
                .iter()
                .find_map(|n| symbol(n))
                .map(|p| unsafe { std::mem::transmute::<*mut c_void, RunningFn>(p) })?;
            Some(Lib { start, stop, running })
        })
        .as_ref()
    }

    fn config_path(port: u16) -> PathBuf {
        std::env::temp_dir().join(format!("hg_proxy_{port}.json"))
    }

    fn error_path(port: u16) -> PathBuf {
        std::env::temp_dir().join(format!("hg_proxy_{port}.err"))
    }

    fn read_error(port: u16) -> String {
        std::fs::read_to_string(error_path(port))
            .unwrap_or_default()
            .trim()
            .to_string()
    }

    fn write_config(port: u16, config: &str) -> Result<(), String> {
        let _ = std::fs::remove_file(error_path(port));
        std::fs::write(config_path(port), config).map_err(|e| format!("保存线路配置失败：{e}"))
    }

    fn start(port: u16) -> Result<(), String> {
        let lib = lib().ok_or_else(|| "没有找到线路内核（ProxyCore 符号缺失）".to_string())?;
        let mut err: *mut c_void = std::ptr::null_mut();
        let ok = unsafe { (lib.start)(port as i32, &mut err) };
        if !ok {
            let msg = read_error(port);
            return Err(if msg.is_empty() { "线路内核启动失败".into() } else { msg });
        }
        Ok(())
    }

    fn stop_core(port: u16) {
        if let Some(lib) = lib() {
            unsafe { (lib.stop)(port as i32) };
        }
        let _ = std::fs::remove_file(config_path(port));
        let _ = std::fs::remove_file(error_path(port));
    }

    fn running(port: u16) -> bool {
        lib().map(|l| unsafe { (l.running)(port as i32) }).unwrap_or(false)
    }

    async fn wait_port(port: u16, timeout: Duration) -> bool {
        let started = Instant::now();
        while !port_open_on(port) {
            if started.elapsed() > timeout {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        true
    }

    pub async fn start_main(config: &str) -> Result<Value, String> {
        stop_core(PROXY_PORT);
        write_config(PROXY_PORT, config)?;
        if let Err(e) = start(PROXY_PORT) {
            stop_core(PROXY_PORT);
            return Err(e);
        }
        if !wait_port(PROXY_PORT, Duration::from_secs(8)).await {
            let tail = read_error(PROXY_PORT);
            stop_core(PROXY_PORT);
            return Err(format!("线路内核启动超时：{tail}"));
        }
        Ok(json!({"ok": true, "port": PROXY_PORT}))
    }

    pub fn stop_main() -> Result<Value, String> {
        stop_core(PROXY_PORT);
        Ok(json!({"ok": true}))
    }

    pub fn status_main() -> Value {
        let alive = running(PROXY_PORT);
        json!({
            "alive": alive,
            "portOpen": port_open_on(PROXY_PORT),
            "log": read_error(PROXY_PORT)
        })
    }

    pub async fn test_main(config: String, port: u16) -> Result<Value, String> {
        write_config(port, &config)?;
        if let Err(e) = start(port) {
            stop_core(port);
            return Ok(json!({"ok": false, "error": e}));
        }
        if !wait_port(port, Duration::from_secs(8)).await {
            let tail = read_error(port);
            stop_core(port);
            return Ok(json!({"ok": false, "error": format!("内核启动超时：{tail}")}));
        }
        let result = super::probe_through_socks(port).await;
        stop_core(port);
        Ok(result)
    }
}

/* ================================ shared ================================= */

fn error_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    let mut depth = 0;
    while let Some(e) = cur {
        parts.push(e.to_string());
        cur = e.source();
        depth += 1;
        if depth > 6 {
            break;
        }
    }
    parts.join(" | ")
}

async fn probe_through_socks(port: u16) -> Value {
    let proxy_url = format!("socks5h://127.0.0.1:{port}");
    // 第二个用 http，避免只看 TLS 层失败；节点只要能把流量送出去就算可用
    let targets = [
        "http://cp.cloudflare.com/generate_204",
        "https://www.gstatic.com/generate_204",
    ];
    let mut result = json!({"ok": false, "ms": Value::Null, "error": "连接测试超时"});
    for target in targets {
        let started = Instant::now();
        let proxy = match reqwest::Proxy::all(&proxy_url) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let client = match reqwest::Client::builder()
            .no_proxy()
            .proxy(proxy)
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(8))
            .user_agent("HGhub/line-test")
            .build()
        {
            Ok(c) => c,
            Err(_) => continue,
        };
        match client.get(target).send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if resp.status().is_success() || status == 204 {
                    result = json!({
                        "ok": true,
                        "ms": started.elapsed().as_millis() as u64,
                        "status": status,
                        "target": target
                    });
                    break;
                }
                result = json!({"ok": false, "ms": Value::Null, "status": status, "error": format!("目标返回 HTTP {status}")});
            }
            Err(e) => {
                result = json!({"ok": false, "ms": Value::Null, "error": error_chain(&e)});
            }
        }
    }
    result
}

/* ================================ commands =============================== */

#[tauri::command]
pub async fn proxy_core_start(
    app: AppHandle,
    state: State<'_, ProxyCore>,
    config: String,
) -> Result<Value, String> {
    valid_config(&config)?;
    #[cfg(target_os = "ios")]
    {
        let _ = (&app, &state);
        ios::start_main(&config).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        native::start(app, &state, config).await
    }
}

#[tauri::command]
pub fn proxy_core_stop(state: State<'_, ProxyCore>) -> Result<Value, String> {
    #[cfg(target_os = "ios")]
    {
        let _ = &state;
        ios::stop_main()
    }
    #[cfg(not(target_os = "ios"))]
    {
        native::stop(&state)
    }
}

#[tauri::command]
pub fn proxy_core_status(app: AppHandle, state: State<'_, ProxyCore>) -> Value {
    #[cfg(target_os = "ios")]
    {
        let _ = (&app, &state);
        ios::status_main()
    }
    #[cfg(not(target_os = "ios"))]
    {
        native::status(&app, &state)
    }
}

#[tauri::command]
pub async fn proxy_core_fetch_subscription(url: String) -> Result<String, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("订阅链接需要以 http:// 或 https:// 开头".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(40))
        .user_agent("clash-verge/1.7")
        .build()
        .map_err(|e| format!("创建请求失败：{e}"))?;
    let resp = client
        .get(&url)
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("拉取订阅失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("订阅服务器返回 HTTP {}", status.as_u16()));
    }
    resp.text().await.map_err(|e| format!("读取订阅内容失败：{e}"))
}

/// 用独立端口的内核测试一个节点是否可用，测试完自动清理。
#[tauri::command]
pub async fn proxy_core_test(app: AppHandle, config: String, port: u16) -> Result<Value, String> {
    if port == PROXY_PORT {
        return Err("测试端口不能与主线路端口相同".into());
    }
    valid_config(&config)?;
    #[cfg(target_os = "ios")]
    {
        let _ = &app;
        ios::test_main(config, port).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        native::test(&app, config, port).await
    }
}
