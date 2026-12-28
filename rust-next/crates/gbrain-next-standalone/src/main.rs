//! Native zero-Bun gbrain-next CLI & stdio JSON-RPC MCP server binary.

use std::io::{self, Read, Write};
use std::process::ExitCode;

use gbrain_next_domain::WireEnvelope;
use gbrain_next_standalone::StandaloneKernel;
use gbrain_next_standalone::stdio_rpc::{MAX_STDIO_LINE_BYTES, StdioRpcServer};

const USAGE: &str = concat!(
    "gbrain-next (Direction B Standalone Zero-Bun Embedded Memory)\n\n",
    "USAGE:\n",
    "  gbrain-next init | import | put | edit | get | delete | search | query\n",
    "  gbrain-next list | find | links | backlinks | add-link | remove-link | timeline\n",
    "  gbrain-next alias | resolve-alias | remember | forget | index compact|status\n",
    "  gbrain-next write-request | export --dir <D> | doctor [--selftest] | errors [CODE]\n",
    "  gbrain-next setup claude-code|codex | migrate --from-pglite <P> | serve | bench ledger\n",
    "  gbrain-next abi-info [--json] | serve-stdio | execute [--remote] (--json <J> | --stdin)\n",
    "  gbrain-next --version | --help | <subcommand> --help\n",
    "GLOBAL FLAGS: --brain <DIR> --json --request-id <ID> --durability full|barrier --readonly\n",
    "              --compaction-mode defer|inline|background|manual --compact-deadline-ms <MS>\n"
);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprint!("{USAGE}");
        return ExitCode::from(2);
    }
    if let Some(code) = gbrain_next_standalone::cli::try_dispatch(&args) {
        return code;
    }

    match args[0].as_str() {
        "--help" | "-h" => {
            print!("{USAGE}");
            ExitCode::SUCCESS
        }
        "--version" | "-V" => {
            println!("{}", gbrain_next_standalone::build_version_string());
            ExitCode::SUCCESS
        }
        "abi-info" => run_abi_info(&args[1..]),
        "doctor" => run_doctor(&args[1..]),
        "serve-stdio" => run_serve_stdio(&args[1..]),
        "execute" => run_execute(&args[1..]),
        other => {
            eprintln!("invalid_params: unknown command '{other}'\n\n{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn run_abi_info(rest: &[String]) -> ExitCode {
    let mut json_mode = false;
    for flag in rest {
        match flag.as_str() {
            "--json" => json_mode = true,
            other => {
                let safe = other.split_once('=').map_or(other, |(k, _)| k);
                eprintln!("invalid_params: unknown flag '{safe}' for abi-info");
                return ExitCode::from(2);
            }
        }
    }

    let kernel = match StandaloneKernel::open_local() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(e.exit_code());
        }
    };
    let info = match kernel.abi_info() {
        Ok(i) => i,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(e.exit_code());
        }
    };
    if json_mode {
        let out = serde_json::to_string(&info).expect("AbiInfo serializes");
        println!("{out}");
    } else {
        println!(
            "gbrain-next {} (abi_version={} target={} schema_fnv1a={})",
            info.crate_version, info.abi_version, info.build_target, info.schema_fingerprint_fnv1a
        );
    }
    ExitCode::SUCCESS
}

fn run_doctor(rest: &[String]) -> ExitCode {
    let mut json_mode = false;
    for flag in rest {
        match flag.as_str() {
            "--json" => json_mode = true,
            "--selftest" => {}
            other => {
                let safe = other.split_once('=').map_or(other, |(k, _)| k);
                eprintln!("invalid_params: unknown flag '{safe}' for doctor");
                return ExitCode::from(2);
            }
        }
    }

    let kernel = match StandaloneKernel::open_local() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(e.exit_code());
        }
    };
    let report = kernel.doctor();
    if json_mode {
        let out = serde_json::to_string(&report).expect("DoctorReport serializes");
        println!("{out}");
    } else {
        println!("doctor ok={}", report.ok);
        for check in &report.checks {
            println!(
                "  [{}] {}: {}",
                if check.ok { "PASS" } else { "FAIL" },
                check.name,
                check.detail
            );
        }
    }
    if report.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn run_serve_stdio(rest: &[String]) -> ExitCode {
    if !rest.is_empty() {
        eprintln!("invalid_params: serve-stdio accepts no positional flags");
        return ExitCode::from(2);
    }
    let server = match StdioRpcServer::open_remote_only() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(e.exit_code());
        }
    };
    let stdin = io::stdin();
    let stdout = io::stdout();
    if let Err(err) = server.serve(stdin.lock(), stdout.lock()) {
        eprintln!("database_error: stdio transport error: {err}");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

fn run_execute(rest: &[String]) -> ExitCode {
    let mut remote_ceiling = false;
    let mut payload: Option<String> = None;
    let mut read_stdin = false;

    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--remote" => {
                remote_ceiling = true;
                i += 1;
            }
            "--stdin" => {
                read_stdin = true;
                i += 1;
            }
            "--json" => {
                let Some(val) = rest.get(i + 1) else {
                    eprintln!("invalid_params: --json requires a JSON payload argument");
                    return ExitCode::from(2);
                };
                payload = Some(val.clone());
                i += 2;
            }
            other => {
                let safe = other.split_once('=').map_or(other, |(k, _)| k);
                eprintln!("invalid_params: unknown flag '{safe}' for execute");
                return ExitCode::from(2);
            }
        }
    }

    if read_stdin && payload.is_some() {
        eprintln!("invalid_params: --json and --stdin are mutually exclusive");
        return ExitCode::from(2);
    }

    let command_json = if read_stdin {
        let mut raw = Vec::new();
        let limit = (MAX_STDIO_LINE_BYTES + 1) as u64;
        if let Err(err) = io::stdin().take(limit).read_to_end(&mut raw) {
            eprintln!("invalid_params: failed reading stdin: {err}");
            return ExitCode::from(2);
        }
        if raw.len() > MAX_STDIO_LINE_BYTES {
            eprintln!("invalid_params: stdin payload exceeds {MAX_STDIO_LINE_BYTES}-byte limit");
            return ExitCode::from(2);
        }
        match String::from_utf8(raw) {
            Ok(s) => s,
            Err(err) => {
                eprintln!("invalid_params: stdin is not valid UTF-8: {err}");
                return ExitCode::from(2);
            }
        }
    } else if let Some(p) = payload {
        p
    } else {
        eprintln!("invalid_params: execute requires --json <PAYLOAD> or --stdin");
        return ExitCode::from(2);
    };

    let kernel = if remote_ceiling {
        StandaloneKernel::open_remote_only()
    } else {
        StandaloneKernel::open_local()
    };
    let kernel = match kernel {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(e.exit_code());
        }
    };

    let bytes = kernel.execute_json(&command_json);
    let mut stdout = io::stdout().lock();
    if let Err(err) = stdout
        .write_all(&bytes)
        .and_then(|()| stdout.write_all(b"\n"))
        .and_then(|()| stdout.flush())
    {
        eprintln!("io_error: failed writing response to stdout: {err}");
        return ExitCode::from(1);
    }

    match serde_json::from_slice::<WireEnvelope>(&bytes) {
        Ok(WireEnvelope::Success(_)) => ExitCode::SUCCESS,
        Ok(WireEnvelope::Error(err)) => ExitCode::from(err.mapping.exit_code),
        Err(_) => ExitCode::from(1),
    }
}
