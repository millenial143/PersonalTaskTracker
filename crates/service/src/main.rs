fn main() {
    if let Err(error) = ltt_service::run_cli(std::env::args_os().collect()) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
