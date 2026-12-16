//! Android 原生接口只由 Rust 调用。登录页只知道哪些连接已保存凭据。
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Wry};

struct Android(PluginHandle<Wry>);

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new("notebook")
        .setup(|app, api| {
            let handle = api.register_android_plugin(
                "io.github.miaowfisherspeaker.meownotebook",
                "NotebookPlugin",
            )?;
            app.manage(Android(handle));
            Ok(())
        })
        .build()
}

#[derive(Default, Serialize, Deserialize)]
pub struct Credentials {
    pub secret: Option<String>,
    pub private_key: Option<String>,
}

pub fn saved(app: &AppHandle) -> Vec<String> {
    app.state::<Android>()
        .0
        .run_mobile_plugin("saved", ())
        .unwrap_or_default()
}

pub fn read(app: &AppHandle, id: &str) -> Result<Credentials, String> {
    let value: Option<String> = app
        .state::<Android>()
        .0
        .run_mobile_plugin("read", json!({ "id": id }))
        .map_err(|_| "无法解密已保存的凭据,请重新输入")?;
    match value {
        Some(text) => serde_json::from_str(&text).map_err(|_| "已保存的凭据损坏,请重新输入".into()),
        None => Ok(Credentials::default()),
    }
}

pub fn write(app: &AppHandle, id: &str, value: Option<&Credentials>) -> Result<(), String> {
    let data = value.map(|v| serde_json::to_string(v).unwrap());
    app.state::<Android>()
        .0
        .run_mobile_plugin("write", json!({ "id": id, "data": data }))
        .map_err(|_| "无法更新 Android 加密凭据,请检查设备存储或取消「记住」".into())
}

pub fn foreground(app: &AppHandle, active: bool) -> Result<(), String> {
    app.state::<Android>()
        .0
        .run_mobile_plugin("foreground", json!({ "active": active }))
        .map_err(|_| "无法启动 SSH 前台服务,请回到应用内重新连接".into())
}

// Android 17 起,只在目标为局域网服务器时申请本地网络权限。
pub async fn check_network(app: &AppHandle, host: &str) -> Result<(), String> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let Ok(mut addresses) = tokio::net::lookup_host((host, 0)).await else {
        return Ok(());
    };
    if addresses.any(|addr| match addr.ip() {
        std::net::IpAddr::V4(ip) => ip.is_private() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => ip.is_unique_local() || ip.is_unicast_link_local(),
    }) {
        app.state::<Android>()
            .0
            .run_mobile_plugin_async::<()>("requestLan", ())
            .await
            .map_err(|_| "连接局域网服务器需要允许「附近的设备」权限")?;
    }
    Ok(())
}
