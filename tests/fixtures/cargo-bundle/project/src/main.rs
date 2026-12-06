use stasis_cargo_util::guarded;

cfg_if::cfg_if! {
    if #[cfg(unix)] {
        const PLATFORM: &str = "unix";
    } else {
        const PLATFORM: &str = "other";
    }
}

fn main() {
    let mut buffer = itoa::Buffer::new();
    let mut old = Vec::new();
    itoa_old::write(&mut old, 7).unwrap();
    println!("{} {} {}", buffer.format(42), String::from_utf8(old).unwrap(), PLATFORM);
    guarded();
}
