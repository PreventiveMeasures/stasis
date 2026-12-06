pub fn guarded() {
    let _guard = scopeguard::guard((), |_| println!("done"));
}
