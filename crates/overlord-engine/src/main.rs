use std::{
    io::{self, BufRead},
    path::PathBuf,
};

fn main() {
    if let Err(e) = run() {
        eprintln!("overlord-engine: {e}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let mut pipe = None;
    let mut db = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("Overlord/journal.db");
    let mut nonce_stdin = false;
    let mut expected = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--pipe" => pipe = args.next(),
            "--db" => {
                db = PathBuf::from(args.next().ok_or("missing --db path")?);
            }
            "--nonce-stdin" => nonce_stdin = true,
            "--expected-client-pid" => {
                expected = Some(
                    args.next()
                        .ok_or("missing PID")?
                        .parse()
                        .map_err(|_| "invalid PID")?,
                );
            }
            _ => return Err(format!("unknown argument {arg}")),
        }
    }
    let pipe = pipe.ok_or("--pipe is required")?;
    if !nonce_stdin {
        return Err("--nonce-stdin is required".into());
    }
    let mut line = String::new();
    io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let mut nonce = line.trim().to_owned().into_bytes();
    line.clear();
    line.shrink_to_fit();
    if nonce.len() < 32 || !nonce.iter().all(|b| b.is_ascii_hexdigit()) {
        nonce.fill(0);
        return Err("nonce must be at least 128-bit hexadecimal".into());
    }
    let engine = overlord_engine::Engine::open(db)?;
    let result = {
        let nonce_str = std::str::from_utf8(&nonce).map_err(|_| "nonce is not valid UTF-8")?;
        overlord_engine::ipc::serve(&pipe, nonce_str, expected, engine)
    };
    nonce.fill(0);
    drop(nonce);
    result
}
