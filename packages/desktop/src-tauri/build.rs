fn main() {
    // HostBridge 命令（设计 §7 + 轻量更新检查）：远程源必须在这里登记、并在能力里 allow-* 才能调用（spike 实测）
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "reveal_task",
            "open_task_in_ide",
            "open_external",
            "get_update_state",
            "check_for_updates",
            "open_update_page",
            "start_update_download",
            "cancel_update_download",
            "install_update_and_restart",
            "pick_directory",
        ]),
    ))
    .expect("tauri build");
}
