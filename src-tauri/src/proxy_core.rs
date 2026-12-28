//! 线路内核（mihomo / Clash Meta）管理：
//! - 安卓 / 桌面：mihomo 二进制子进程（安卓从 nativeLibraryDir 执行 libmihomo.so）
//! - iOS：gomobile 绑定的静态库 ProxyCore.framework（进程内 hub.Parse，无需子进程）
//! 延迟测试统一走 mihomo 的外部控制接口 `/proxies/{name}/delay`（与 Clash / Clash Meta 同口径）。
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

pub const PROXY_PORT: u16 = 17890;
/// mihomo 主线路的外部控制端口（写在生成的主线路配置里）
pub const CONTROLLER_PORT: u16 = 19090;
/// 延迟测试地址：与 Clash / Clash Meta 默认 URLTest 目标一致
const TEST_URL: &str = "http://www.gstatic.com/generate_204";
const TEST_TIMEOUT_MS: u64 = 5000;

#[cfg(all(not(target_os = "ios"), not(target_os = "android")))]
#[derive(Default)]
pub struct ProxyCore {
    child: Mutex<Option<Child>>,
}

#[cfg(any(target_os = "ios", target_os = "android"))]
#[derive(Default)]
pub struct ProxyCore;

fn port_open_on(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn valid_config(config: &str) -> Result<(), String> {
    let parsed: Value =
        serde_json::from_str(config).map_err(|_| "线路配置不是有效的 JSON".to_string())?;
    let has_proxies = parsed
        .get("proxies")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let has_providers = parsed.get("proxy-providers").is_some();
    if !has_proxies && !has_providers {
        return Err("线路配置缺少 proxies".into());
    }
    Ok(())
}

/// REST 路径里的代理名需要百分号编码（节点名带 emoji / 中文 / 竖线等）
fn percent_encode_path(segment: &str) -> String {
    let mut out = String::new();
    for b in segment.as_bytes() {
        let c = *b;
        if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'~') {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{:02X}", c));
        }
    }
    out
}

type DelayRow = (String, Value);

async fn probe_delay(controller_port: u16, names: &[String]) -> Vec<Value> {
    let client = match reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(TEST_TIMEOUT_MS / 1000 + 6))
        .user_agent("HGHub/line-test")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return names
                .iter()
                .map(|n| json!({"name": n, "ok": false, "ms": Value::Null, "error": e.to_string()}))
                .collect()
        }
    };
    let mut results: Vec<Value> = Vec::with_capacity(names.len());
    // 每批 6 个并发，等价于 Clash 的批量测速
    for chunk in names.chunks(6) {
        let mut futs = Vec::new();
        for name in chunk {
            let client = client.clone();
            let name = name.clone();
            let path = format!(
                "http://127.0.0.1:{}/proxies/{}/delay",
                controller_port,
                percent_encode_path(&name)
            );
            futs.push(async move {
                let row: DelayRow = match client
                    .get(&path)
                    .query(&[("timeout", TEST_TIMEOUT_MS.to_string()), ("url", TEST_URL.to_string())])
                    .send()
                    .await
                {
                    Ok(resp) => {
                        let status = resp.status();
                        let text = resp.text().await.unwrap_or_default();
                        if status.is_success() {
                            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                                if let Some(ms) = v.get("delay").and_then(|x| x.as_i64()) {
                                    if ms > 0 {
                                        (
                                            name.clone(),
                                            json!({"name": name, "ok": true, "ms": ms}),
                                        )
                                    } else {
                                        (
                                            name.clone(),
                                            json!({"name": name, "ok": false, "ms": Value::Null, "error": "延迟为 0"}),
                                        )
                                    }
                                } else {
                                    let msg = v
                                        .get("message")
                                        .and_then(|m| m.as_str())
                                        .filter(|s| !s.is_empty())
                                        .unwrap_or("测速失败")
                                        .to_string();
                                    (
                                        name.clone(),
                                        json!({"name": name, "ok": false, "ms": Value::Null, "error": msg}),
                                    )
                                }
                            } else {
                                (
                                    name.clone(),
                                    json!({"name": name, "ok": false, "ms": Value::Null, "error": "测速响应无效"}),
                                )
                            }
                        } else {
                            let msg = serde_json::from_str::<Value>(&text)
                                .ok()
                                .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(|s| s.to_string()))
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
                            (
                                name.clone(),
                                json!({"name": name, "ok": false, "ms": Value::Null, "error": msg}),
                            )
                        }
                    }
                    Err(e) => (
                        name.clone(),
                        json!({"name": name, "ok": false, "ms": Value::Null, "error": e.to_string()}),
                    ),
                };
                row
            });
        }
        let rows = futures_util::future::join_all(futs).await;
        results.extend(rows.into_iter().map(|(_, v)| v));
    }
    results
}

/* ============================ Android / desktop ============================ */

#[cfg(all(not(target_os = "ios"), not(target_os = "android")))]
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
            let path = dir.join("libmihomo.so");
            if path.exists() {
                return Ok(path);
            }
            return Err(format!("没有找到线路内核：{}", path.display()));
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = app;
            if let Ok(value) = std::env::var("HGHUB_MIHOMO") {
                let path = PathBuf::from(value);
                if path.exists() {
                    return Ok(path);
                }
            }
            Err("当前平台未集成线路内核（设置 HGHUB_MIHOMO 指向 mihomo 可执行文件）".to_string())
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
        log_tail_file(&dir.join("mihomo.log"), max)
    }

    fn stop_child(state: &ProxyCore) {
        let mut guard = state.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn spawn(dir: &Path, bin: &Path, cfg_path: &Path) -> Result<Child, String> {
        let log_path = dir.join("mihomo.log");
        let out = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&log_path)
            .map_err(|e| format!("创建线路日志失败：{e}"))?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        let mut cmd = Command::new(bin);
        cmd.arg("-d")
            .arg(dir)
            .arg("-f")
            .arg(cfg_path)
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err));
        cmd.spawn().map_err(|e| format!("启动线路内核失败：{e}"))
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
        let cfg_path = dir.join("mihomo.json");
        std::fs::write(&cfg_path, &config).map_err(|e| format!("保存线路配置失败：{e}"))?;

        let bin = core_binary(&app)?;
        let child = spawn(&dir, &bin, &cfg_path)?;
        {
            let mut guard = state.child.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(child);
        }

        let start = Instant::now();
        loop {
            let mixed_ok = port_open_on(PROXY_PORT);
            let ctl_ok = port_open_on(CONTROLLER_PORT);
            if mixed_ok && ctl_ok {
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
            let tail_now = log_tail(&dir, 1200);
            if tail_now.contains("Start Mixed") && tail_now.contains("error") {
                stop_child(state);
                return Err(format!("线路内核端口被占用（{} 或 {} 可能与其它 VPN/代理 App 冲突），请关闭其它代理 App 后重试。日志：{}", PROXY_PORT, CONTROLLER_PORT, tail_now));
            }
            if start.elapsed() > Duration::from_secs(10) {
                stop_child(state);
                return Err(format!("线路内核启动超时：{}", tail_now));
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

    /// 用临时 mihomo 内核（只开外部控制端口）逐节点走 /proxies/{name}/delay，测完自动清理。
    pub async fn test(app: &AppHandle, config: String, port: u16, names: Vec<String>) -> Result<Value, String> {
        let dir = core_dir(app)?;
        let cfg_path = dir.join(format!("mihomo-test-{port}.json"));
        std::fs::write(&cfg_path, &config).map_err(|e| format!("保存测试配置失败：{e}"))?;

        let bin = core_binary(app)?;
        let mut child = spawn(&dir, &bin, &cfg_path)?;

        let start = Instant::now();
        let mut ready = false;
        loop {
            if port_open_on(port) {
                ready = true;
                break;
            }
            if let Ok(Some(status)) = child.try_wait() {
                let tail = log_tail(&dir, 900);
                let _ = std::fs::remove_file(&cfg_path);
                return Err(format!("测试内核已退出（{status}）：{tail}"));
            }
            if start.elapsed() > Duration::from_secs(10) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        if !ready {
            let tail = log_tail(&dir, 900);
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&cfg_path);
            return Err(format!("测试内核启动超时：{tail}"));
        }

        let results = probe_delay(port, &names).await;

        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_file(&cfg_path);
        Ok(Value::Array(results))
    }
}

/* =================================== Android =================================== */

/// 安卓：mihomo 以内嵌 c-shared 动态库（libmihomo.so，导出 hg_start/hg_stop/hg_running）加载进本进程，
/// 不再用「从 nativeLibraryDir 直接 exec ELF」的方式，减少杀毒误报，也省掉子进程管理。
#[cfg(target_os = "android")]
mod android_core {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;
    use tauri::Manager;

    type StartFn = unsafe extern "C" fn(*const c_char) -> c_int;
    type StopFn = unsafe extern "C" fn();
    type RunningFn = unsafe extern "C" fn() -> c_int;

    struct Lib {
        start: StartFn,
        stop: StopFn,
        running: RunningFn,
    }
    unsafe impl Send for Lib {}
    unsafe impl Sync for Lib {}

    static LIB: OnceLock<Option<Lib>> = OnceLock::new();
    const RTLD_NOW: c_int = 2;

    extern "C" {
        fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    fn core_dir(app: &AppHandle) -> Result<PathBuf, String> {
        let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let dir = base.join("proxycore");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }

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

    fn lib() -> Option<&'static Lib> {
        LIB.get_or_init(|| {
            let dir = android_native_lib_dir().ok()?;
            let path = dir.join("libmihomo.so");
            let c = CString::new(path.to_string_lossy().as_bytes()).ok()?;
            let handle = unsafe { dlopen(c.as_ptr(), RTLD_NOW) };
            if handle.is_null() {
                return None;
            }
            let sym = |name: &str| -> Option<*mut c_void> {
                let c = CString::new(name).ok()?;
                let p = unsafe { dlsym(handle, c.as_ptr()) };
                if p.is_null() { None } else { Some(p) }
            };
            let start = sym("hg_start").map(|p| unsafe { std::mem::transmute::<*mut c_void, StartFn>(p) })?;
            let stop = sym("hg_stop").map(|p| unsafe { std::mem::transmute::<*mut c_void, StopFn>(p) })?;
            let running = sym("hg_running").map(|p| unsafe { std::mem::transmute::<*mut c_void, RunningFn>(p) })?;
            Some(Lib { start, stop, running })
        })
        .as_ref()
    }

    fn read_err(cfg_path: &Path) -> String {
        let mut p = cfg_path.to_path_buf();
        p.set_extension("json.err");
        std::fs::read_to_string(p).unwrap_or_default().trim().to_string()
    }

    fn write_cfg(dir: &Path, name: &str, config: &str) -> Result<PathBuf, String> {
        let path = dir.join(name);
        let mut err = path.clone();
        err.set_extension("json.err");
        let _ = std::fs::remove_file(&err);
        std::fs::write(&path, config).map_err(|e| format!("保存线路配置失败：{e}"))?;
        Ok(path)
    }

    fn ffi_start(cfg_path: &Path) -> Result<(), String> {
        let lib = lib().ok_or_else(|| "没有找到线路内核（libmihomo.so 加载失败）".to_string())?;
        let cpath = CString::new(cfg_path.to_string_lossy().as_bytes()).map_err(|_| "配置路径无效".to_string())?;
        let rc = unsafe { (lib.start)(cpath.as_ptr()) };
        if rc != 0 {
            let msg = read_err(cfg_path);
            return Err(if msg.is_empty() { format!("线路内核启动失败（code {rc}）") } else { format!("线路内核启动失败：{msg}") });
        }
        Ok(())
    }

    fn ffi_stop() {
        if let Some(lib) = lib() {
            unsafe { (lib.stop)() };
        }
    }

    pub async fn start(app: &AppHandle, config: &str) -> Result<Value, String> {
        let dir = core_dir(app)?;
        let cfg_path = write_cfg(&dir, "mihomo.json", config)?;
        ffi_start(&cfg_path)?;
        let t0 = Instant::now();
        loop {
            if port_open_on(PROXY_PORT) && port_open_on(CONTROLLER_PORT) {
                return Ok(json!({"ok": true, "port": PROXY_PORT}));
            }
            if t0.elapsed() > Duration::from_secs(12) {
                ffi_stop();
                return Err(format!("线路内核启动超时：端口 {}/{} 未就绪", PROXY_PORT, CONTROLLER_PORT));
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
    }

    pub fn stop() -> Result<Value, String> {
        ffi_stop();
        Ok(json!({"ok": true}))
    }

    pub fn status(app: &AppHandle) -> Value {
        let alive = lib().map(|l| unsafe { (l.running)() == 1 }).unwrap_or(false);
        let log = core_dir(app)
            .map(|d| read_err(&d.join("mihomo.json")))
            .unwrap_or_default();
        json!({"alive": alive, "portOpen": port_open_on(PROXY_PORT), "log": log})
    }

    pub async fn test(app: &AppHandle, config: String, port: u16, names: Vec<String>) -> Result<Value, String> {
        // 主线路运行中：直接用它（19090 控制器）的 /proxies/{name}/delay，主线路配置包含全部节点
        if status(app)["alive"].as_bool().unwrap_or(false) && port_open_on(CONTROLLER_PORT) {
            let results = probe_delay(CONTROLLER_PORT, &names).await;
            return Ok(Value::Array(results));
        }
        let dir = core_dir(app)?;
        let cfg_path = write_cfg(&dir, &format!("mihomo-test-{port}.json"), &config)?;
        ffi_start(&cfg_path)?;
        let t0 = Instant::now();
        while !port_open_on(port) {
            if t0.elapsed() > Duration::from_secs(10) {
                ffi_stop();
                let _ = std::fs::remove_file(&cfg_path);
                return Err("测试内核启动超时".to_string());
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        let results = probe_delay(port, &names).await;
        ffi_stop();
        let _ = std::fs::remove_file(&cfg_path);
        Ok(Value::Array(results))
    }
}

/* ================================== iOS ================================== */

#[cfg(target_os = "ios")]
mod ios {
    use super::*;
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
        if !wait_port(PROXY_PORT, Duration::from_secs(10)).await {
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

    /// iOS 的 mihomo 是进程内单实例：
    /// - 主线路在跑：直接用它（9090 控制器）的 /proxies/{name}/delay 测（主线路配置包含全部节点）
    /// - 主线路没跑：用临时端口启动测试配置，测完关闭
    pub async fn test_main(config: String, port: u16, names: Vec<String>) -> Result<Value, String> {
        if running(PROXY_PORT) && port_open_on(CONTROLLER_PORT) {
            let results = probe_delay(CONTROLLER_PORT, &names).await;
            return Ok(Value::Array(results));
        }
        write_config(port, &config)?;
        if let Err(e) = start(port) {
            stop_core(port);
            return Err(e);
        }
        if !wait_port(port, Duration::from_secs(10)).await {
            let tail = read_error(port);
            stop_core(port);
            return Err(format!("内核启动超时：{tail}"));
        }
        let results = probe_delay(port, &names).await;
        stop_core(port);
        Ok(Value::Array(results))
    }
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
    #[cfg(target_os = "android")]
    {
        let _ = &state;
        android_core::start(&app, &config).await
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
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
    #[cfg(target_os = "android")]
    {
        let _ = &state;
        android_core::stop()
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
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
    #[cfg(target_os = "android")]
    {
        let _ = &state;
        android_core::status(&app)
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        native::status(&app, &state)
    }
}

#[tauri::command]
pub async fn proxy_core_fetch_subscription(
    url: String,
    headers: Option<std::collections::HashMap<String, String>>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("地址需要以 http:// 或 https:// 开头".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .user_agent("clash-verge/1.7")
        .build()
        .map_err(|e| format!("创建请求失败：{e}"))?;
    let mut last_err = String::new();
    for attempt in 0..2 {
        let mut req = client.get(&url).header("Accept", "*/*");
        if let Some(h) = &headers {
            for (k, v) in h {
                req = req.header(k, v);
            }
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let code = status.as_u16();
                let body = resp.text().await.unwrap_or_default();
                if status.is_success() || code == 401 || code == 403 || code == 404 {
                    // 非 2xx 也把响应体交回前端（服务器会返回 JSON 错误说明）
                    return Ok(body);
                }
                last_err = format!("服务器返回 HTTP {}", code);
            }
            Err(e) => {
                last_err = format!("网络请求失败：{e}");
            }
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
    }
    Err(last_err)
}

/// 应用内下载更新包（安卓 APK），保存到应用缓存目录并返回路径。
#[tauri::command]
pub async fn download_update(app: AppHandle, url: String) -> Result<String, String> {
    use tauri::Manager;
    if url.trim().is_empty() {
        return Err("下载地址为空".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(300))
        .user_agent("clash-verge/1.7")
        .build()
        .map_err(|e| format!("创建请求失败：{e}"))?;
    let resp = client
        .get(url.trim())
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("下载失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("下载失败：HTTP {}", status.as_u16()));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("下载中断：{e}"))?;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("hghub-update.apk");
    std::fs::write(&path, &bytes).map_err(|e| format!("保存安装包失败：{e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 调起系统安装器安装刚下载的 APK（安卓）。
#[tauri::command]
pub fn install_apk(path: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        install_apk_android(&path)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = path;
        Err("当前平台不支持应用内安装".into())
    }
}

#[cfg(target_os = "android")]
fn install_apk_android(path: &str) -> Result<(), String> {
    use jni::objects::{JObject, JString, JValue};
    let context = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }.map_err(|e| e.to_string())?;
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let ctx = unsafe { JObject::from_raw(context.context() as jni::sys::jobject) };

    let run = |env: &mut jni::JNIEnv| -> Result<(), String> {
        let pkg_s = env
            .call_method(&ctx, "getPackageName", "()Ljava/lang/String;", &[])
            .and_then(|v| v.l())
            .map_err(|e| e.to_string())?;
        let pkg: String = env
            .get_string(&JString::from(pkg_s))
            .map_err(|e| e.to_string())?
            .into();
        let authority = JObject::from(
            env.new_string(format!("{}.fileprovider", pkg))
                .map_err(|e| e.to_string())?,
        );
        let path_s = JObject::from(
            env.new_string(path).map_err(|e| e.to_string())?,
        );
        let file = env
            .new_object(
                "java/io/File",
                "(Ljava/lang/String;)V",
                &[JValue::Object(&path_s)],
            )
            .map_err(|e| e.to_string())?;
        let uri = env
            .call_static_method(
                "androidx/core/content/FileProvider",
                "getUriForFile",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/io/File;)Landroid/net/Uri;",
                &[
                    JValue::Object(&ctx),
                    JValue::Object(&authority),
                    JValue::Object(&file),
                ],
            )
            .and_then(|v| v.l())
            .map_err(|e| e.to_string())?;
        let action = JObject::from(
            env.new_string("android.intent.action.VIEW")
                .map_err(|e| e.to_string())?,
        );
        let mime = JObject::from(
            env.new_string("application/vnd.android.package-archive")
                .map_err(|e| e.to_string())?,
        );
        let intent = env
            .new_object(
                "android/content/Intent",
                "(Ljava/lang/String;)V",
                &[JValue::Object(&action)],
            )
            .map_err(|e| e.to_string())?;
        env.call_method(
            &intent,
            "setDataAndType",
            "(Landroid/net/Uri;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&uri), JValue::Object(&mime)],
        )
        .map_err(|e| e.to_string())?;
        // FLAG_GRANT_READ_URI_PERMISSION | FLAG_ACTIVITY_NEW_TASK
        env.call_method(
            &intent,
            "addFlags",
            "(I)Landroid/content/Intent;",
            &[JValue::Int(1 | 0x1000_0000)],
        )
        .map_err(|e| e.to_string())?;
        env.call_method(
            &ctx,
            "startActivity",
            "(Landroid/content/Intent;)V",
            &[JValue::Object(&intent)],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    };
    let result = run(&mut env);
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
    result.map_err(|e| format!("打开安装器失败：{e}"))
}

/// 用 mihomo 的外部控制接口批量测节点延迟（与 Clash / Clash Meta 同一口径）。
/// - config：测试内核配置（JSON 文本，external-controller 为 127.0.0.1:{port}）
/// - port：测试内核的外部控制端口
/// - names：要测的节点名（与配置里 proxies 的 name 一致）
#[tauri::command]
pub async fn proxy_core_test(
    app: AppHandle,
    config: String,
    port: u16,
    names: Vec<String>,
) -> Result<Value, String> {
    if port == PROXY_PORT || port == CONTROLLER_PORT {
        return Err("测试端口不能与主线路线路端口或控制器端口相同".into());
    }
    valid_config(&config)?;
    if names.is_empty() {
        return Ok(Value::Array(vec![]));
    }
    #[cfg(target_os = "ios")]
    {
        let _ = &app;
        ios::test_main(config, port, names).await
    }
    #[cfg(target_os = "android")]
    {
        android_core::test(&app, config, port, names).await
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        native::test(&app, config, port, names).await
    }
}
