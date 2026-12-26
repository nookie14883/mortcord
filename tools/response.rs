//! Local window-thread timing only. Does not read window contents, start apps or send input.
use std::time::{Duration, Instant};

#[link(name = "user32")]
unsafe extern "system" {
    fn IsWindowVisible(window: isize) -> i32;
    fn GetWindowThreadProcessId(window: isize, pid: *mut u32) -> u32;
    fn SendMessageTimeoutW(
        window: isize,
        message: u32,
        w: usize,
        l: isize,
        flags: u32,
        timeout_ms: u32,
        result: *mut usize,
    ) -> isize;
}

fn sample(window: isize, expected: u32) -> u128 {
    let mut pid = 0;
    let mut result = 0;
    // The calling script passes MainWindowHandle and process ID for each application.
    unsafe {
        assert!(window > 0 && IsWindowVisible(window) != 0, "window hidden");
        assert_ne!(GetWindowThreadProcessId(window, &mut pid), 0);
        assert_eq!(pid, expected, "window changed");
        let start = Instant::now();
        let ok = SendMessageTimeoutW(window, 0, 0, 0, 1 | 2 | 32, 500, &mut result);
        let ns = start.elapsed().as_nanos();
        assert_ne!(ok, 0, "timeout or inaccessible window");
        ns
    }
}

fn main() {
    let args: Vec<isize> = std::env::args()
        .skip(1)
        .map(|s| s.parse().expect("expected window and process IDs"))
        .collect();
    assert_eq!(args.len(), 4);
    let mut samples = [Vec::new(), Vec::new()];
    for pair in 0..210 {
        for i in [pair % 2, 1 - pair % 2] {
            let ns = sample(args[i * 2], args[i * 2 + 1] as u32);
            if pair >= 10 {
                samples[i].push(ns);
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    for (name, mut values) in ["Mortcord", "Discord"].into_iter().zip(samples) {
        values.sort_unstable();
        let median = (values[99] + values[100]) as f64 / 2000.0;
        println!(
            "{name} WM_NULL n=200 p50 {median:.1} us p95 {:.1} us",
            values[189] as f64 / 1000.0
        );
    }
}
