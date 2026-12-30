use serde_json::{json, Value};

#[cfg(target_os = "ios")]
mod api {
    use std::ffi::{c_char, c_int};

    extern "C" {
        pub fn hg_player_open(url: *const c_char, autoplay: c_int, rate: f64, muted: c_int, volume: f64) -> c_int;
        pub fn hg_player_close();
        pub fn hg_player_play();
        pub fn hg_player_pause();
        pub fn hg_player_seek(seconds: f64);
        pub fn hg_player_set_rate(rate: f64);
        pub fn hg_player_set_volume(volume: f64, muted: c_int);
        pub fn hg_player_set_fit(cover: c_int);
        pub fn hg_player_set_frame(
            x: f64,
            y: f64,
            w: f64,
            h: f64,
            scale: f64,
            pan_x: f64,
            pan_y: f64,
        );
        pub fn hg_player_time() -> f64;
        pub fn hg_player_duration() -> f64;
        pub fn hg_player_buffered() -> f64;
        pub fn hg_player_status() -> c_int;
        pub fn hg_player_playing() -> c_int;
        pub fn hg_player_error() -> c_int;
        pub fn hg_player_width() -> f64;
        pub fn hg_player_height() -> f64;
    }
}

/// iOS 原生 AVPlayer 播放内核（Swift 侧 HgPlayer.swift 提供 C 接口）。
/// action: open / close / play / pause / seek / set_rate / set_volume / set_fit / set_frame / state
#[tauri::command]
pub async fn ios_player_command(
    action: String,
    params: Option<Value>,
) -> Result<Value, String> {
    #[cfg(target_os = "ios")]
    {
        use std::ffi::CString;
        let p = params.unwrap_or_else(|| json!({}));
        let num = |k: &str| p.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let text = |k: &str| p.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let flag = |k: &str| p.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
        match action.as_str() {
            "open" => {
                let url = text("url");
                if url.is_empty() {
                    return Err("播放地址为空".into());
                }
                let c = CString::new(url).map_err(|_| "播放地址无效".to_string())?;
                let ok = unsafe {
                    api::hg_player_open(
                        c.as_ptr(),
                        if flag("autoplay") { 1 } else { 0 },
                        num("rate"),
                        if flag("muted") { 1 } else { 0 },
                        num("volume"),
                    )
                };
                if ok == 0 {
                    return Err("原生播放器启动失败".into());
                }
                Ok(json!({ "ok": true }))
            }
            "close" => {
                unsafe { api::hg_player_close() };
                Ok(json!({ "ok": true }))
            }
            "play" => {
                unsafe { api::hg_player_play() };
                Ok(json!({ "ok": true }))
            }
            "pause" => {
                unsafe { api::hg_player_pause() };
                Ok(json!({ "ok": true }))
            }
            "seek" => {
                unsafe { api::hg_player_seek(num("seconds")) };
                Ok(json!({ "ok": true }))
            }
            "set_rate" => {
                unsafe { api::hg_player_set_rate(num("rate")) };
                Ok(json!({ "ok": true }))
            }
            "set_volume" => {
                unsafe { api::hg_player_set_volume(num("volume"), if flag("muted") { 1 } else { 0 }) };
                Ok(json!({ "ok": true }))
            }
            "set_fit" => {
                unsafe { api::hg_player_set_fit(if flag("cover") { 1 } else { 0 }) };
                Ok(json!({ "ok": true }))
            }
            "set_frame" => {
                unsafe {
                    api::hg_player_set_frame(
                        num("x"),
                        num("y"),
                        num("w"),
                        num("h"),
                        if p.get("scale").is_some() { num("scale") } else { 1.0 },
                        num("panX"),
                        num("panY"),
                    )
                };
                Ok(json!({ "ok": true }))
            }
            "state" => Ok(json!({
                "time": unsafe { api::hg_player_time() },
                "duration": unsafe { api::hg_player_duration() },
                "buffered": unsafe { api::hg_player_buffered() },
                "status": unsafe { api::hg_player_status() },
                "playing": unsafe { api::hg_player_playing() } != 0,
                "error": unsafe { api::hg_player_error() } != 0,
                "width": unsafe { api::hg_player_width() },
                "height": unsafe { api::hg_player_height() },
            })),
            other => Err(format!("未知的原生播放器操作：{other}")),
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (action, params);
        Err("原生播放器仅支持 iOS".into())
    }
}
