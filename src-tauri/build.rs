fn main() {
    println!("cargo:rustc-check-cfg=cfg(miniterm_lab)");
    println!("cargo:rerun-if-env-changed=MINITERM_LAB_BUILD");
    if std::env::var("MINITERM_LAB_BUILD").as_deref() == Ok("1") {
        println!("cargo:rustc-cfg=miniterm_lab");
    }
    tauri_build::build()
}
