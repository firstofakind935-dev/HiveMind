//! Packs the page (npm run build:ui makes it) into the program.
use std::{env, fs, path::{Path, PathBuf}};

fn walk(root: &Path, dir: &Path, out: &mut String) {
    let mut files: Vec<_> = fs::read_dir(dir).unwrap_or_else(|_| panic!("{} is missing. Run \"npm run build\" in the main folder first.", dir.display())).flatten().map(|e| e.path()).collect();
    files.sort();
    for p in files {
        if p.is_dir() { walk(root, &p, out); continue }
        let kind = match p.extension().and_then(|e| e.to_str()) { Some("html") => "text/html; charset=utf-8", Some("js") => "text/javascript", Some("css") => "text/css", Some("svg") => "image/svg+xml", Some("woff2") => "font/woff2", _ => continue };
        let name = format!("/{}", p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"));
        *out += &format!("({name:?}, {kind:?}, include_bytes!({:?})),\n", p.to_string_lossy());
    }
}

fn main() {
    let page = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../dist/ui");
    println!("cargo:rerun-if-changed={}", page.display());
    let mut list = String::new();
    walk(&page, &page, &mut list);
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("page.rs"), format!("pub static PAGE: &[(&str, &str, &[u8])] = &[\n{list}];")).unwrap();
    #[cfg(windows)] {
        println!("cargo:rerun-if-changed=../installer/hivemind.ico");
        let mut r = winresource::WindowsResource::new();
        r.set_icon("../installer/hivemind.ico").set("ProductName", "HiveMind Queen Bee").set("FileDescription", "HiveMind Queen Bee").set("CompanyName", "HiveMind");
        r.compile().unwrap();
    }
}
