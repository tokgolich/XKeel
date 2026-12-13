fn main() {
    // HostBridge 命令（设计 §7）：远程源必须在这里登记、并在能力里 allow-* 才能调用（spike 实测）
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "reveal_task",
            "open_task_in_ide",
            "open_external",
        ]),
    ))
    .expect("tauri build");
}
