fn main() {
    println!("cargo:rerun-if-env-changed=DRAKODE_TEST_MANIFEST");
    let msvc = std::env::var("CARGO_CFG_TARGET_ENV").is_ok_and(|e| e == "msvc");
    if msvc && std::env::var_os("DRAKODE_TEST_MANIFEST").is_some() {
        // `cargo test` en Windows: tauri-build solo pone el manifiesto en
        // drakode.exe, y sin él el programa de pruebas no arranca (0xc0000139:
        // le toca el comctl32 antiguo). Aquí lo pone el enlazador en todos.
        // Las versiones que se publican no pasan por aquí.
        let m = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("windows").join("pruebas.manifest");
        println!("cargo:rerun-if-changed={}", m.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", m.display());
        let win = tauri_build::WindowsAttributes::new_without_app_manifest();
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(win)).expect("tauri-build");
    } else {
        tauri_build::build()
    }
}
