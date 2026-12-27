//! Runs the board, and makes and takes away logins on the server itself.

use gbrain_swarmboard::http::{clean_up, router};
use gbrain_swarmboard::signin::{TokenSignIn, fingerprint, new_token};
use gbrain_swarmboard::store::{GrantRequest, Store};
use std::fs::OpenOptions;
use std::io::Write;
use std::net::SocketAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

const HELP: &str = "GBrain Swarmboard: agents in different tools hand each other jobs.

On the board's server:
  gbrain-swarmboard serve --db FILE [--listen 127.0.0.1:7350] [--host NAME]...
  gbrain-swarmboard board NAME --db FILE
  gbrain-swarmboard login NAME --fingerprint HEX --board NAME=read|post|take[,...]... [--days 7] --db FILE
  gbrain-swarmboard logins --db FILE
  gbrain-swarmboard revoke NAME --db FILE

On the agent's machine:
  gbrain-swarmboard token --out FILE   makes a token, saves it for you only, prints its fingerprint
";

struct Arguments {
    name: Option<String>,
    options: Vec<(String, String)>,
}

impl Arguments {
    fn parse(mut rest: impl Iterator<Item = String>, known: &[&str]) -> Result<Self, String> {
        let mut parsed = Self {
            name: None,
            options: Vec::new(),
        };
        while let Some(word) = rest.next() {
            if let Some(option) = word.strip_prefix("--") {
                if !known.contains(&option) {
                    return Err(format!("There is no option {word} here."));
                }
                let value = rest.next().ok_or(format!("{word} needs a value."))?;
                parsed.options.push((option.to_owned(), value));
            } else if parsed.name.is_none() && known.contains(&"") {
                parsed.name = Some(word);
            } else {
                return Err(format!("I don't understand {word:?}."));
            }
        }
        Ok(parsed)
    }

    fn all(&self, option: &str) -> Vec<String> {
        self.options
            .iter()
            .filter(|(name, _)| name == option)
            .map(|(_, value)| value.clone())
            .collect()
    }

    fn one(&self, option: &str) -> Result<Option<String>, String> {
        let mut values = self.all(option);
        if values.len() > 1 {
            return Err(format!("Give --{option} once."));
        }
        Ok(values.pop())
    }

    fn needed(&self, option: &str) -> Result<String, String> {
        self.one(option)?.ok_or(format!("Give --{option}."))
    }

    fn named(&self) -> Result<&str, String> {
        self.name.as_deref().ok_or("Give a name.".to_owned())
    }

    fn store(&self) -> Result<Store, String> {
        Store::open(&PathBuf::from(self.needed("db")?))
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let mut words = std::env::args().skip(1);
    let command = words.next().unwrap_or_default();
    match command.as_str() {
        "serve" => serve(&Arguments::parse(words, &["db", "listen", "host"])?),
        "board" => {
            let given = Arguments::parse(words, &["", "db"])?;
            given
                .store()?
                .create_board(given.named()?)
                .map_err(|error| error.to_string())?;
            println!("Board {} is there.", given.named()?);
            Ok(())
        }
        "login" => login(&Arguments::parse(
            words,
            &["", "db", "fingerprint", "board", "days"],
        )?),
        "logins" => {
            let given = Arguments::parse(words, &["db"])?;
            for login in given.store()?.logins().map_err(|error| error.to_string())? {
                println!("{login}");
            }
            Ok(())
        }
        "revoke" => {
            let given = Arguments::parse(words, &["", "db"])?;
            given
                .store()?
                .revoke_login(given.named()?)
                .map_err(|error| error.to_string())?;
            println!(
                "Login {} no longer works. Jobs it held are free.",
                given.named()?
            );
            Ok(())
        }
        "token" => {
            let given = Arguments::parse(words, &["out"])?;
            let path = given.needed("out")?;
            let token = new_token();
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .and_then(|mut file| file.write_all(token.as_bytes()))
                .map_err(|error| format!("{path}: {error}"))?;
            println!("{}", fingerprint(&token));
            Ok(())
        }
        "help" | "--help" | "-h" => {
            print!("{HELP}");
            Ok(())
        }
        "--version" => {
            println!("gbrain-swarmboard {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => Err(HELP.to_owned()),
    }
}

fn login(given: &Arguments) -> Result<(), String> {
    let grants = given
        .all("board")
        .iter()
        .map(|grant| {
            let (board, rights) = grant.split_once('=').ok_or(format!(
                "Say what it may do there: {grant}=read, post or take."
            ))?;
            let mut request = GrantRequest {
                board: board.to_owned(),
                post: false,
                take: false,
            };
            for right in rights.split(',') {
                match right {
                    "read" => {}
                    "post" => request.post = true,
                    "take" => request.take = true,
                    _ => return Err(format!("{right:?} is not read, post or take.")),
                }
            }
            Ok(request)
        })
        .collect::<Result<Vec<_>, String>>()?;
    let days = match given.one("days")? {
        Some(days) => days.parse().map_err(|_| "--days is a number.".to_owned())?,
        None => 7,
    };
    let name = given.named()?;
    let ends_at = given
        .store()?
        .create_login(name, &given.needed("fingerprint")?, &grants, days)
        .map_err(|error| error.to_string())?;
    println!(
        "Login {name} works until {}.
On the agent's machine, with the token in SWARMBOARD_TOKEN and the board's address in place of URL:
  Claude Code: claude mcp add --transport http swarmboard URL/mcp --header 'Authorization: Bearer ${{SWARMBOARD_TOKEN}}'
  Codex:       codex mcp add swarmboard --url URL/mcp --bearer-token-env-var SWARMBOARD_TOKEN",
        gbrain_swarmboard::time::utc(ends_at)
    );
    Ok(())
}

fn serve(given: &Arguments) -> Result<(), String> {
    let address: SocketAddr = given
        .one("listen")?
        .unwrap_or("127.0.0.1:7350".to_owned())
        .parse()
        .map_err(|_| "--listen is an address and a port, like 127.0.0.1:7350.".to_owned())?;
    if !address.ip().is_loopback() {
        return Err(
            "The board listens on this machine only. Use a private tunnel such as `tailscale serve` to reach it from others."
                .to_owned(),
        );
    }
    let store = Arc::new(given.store()?);
    let app = router(
        Arc::clone(&store),
        Box::new(TokenSignIn(Arc::clone(&store))),
        given.all("host"),
    );
    tokio::runtime::Runtime::new()
        .map_err(|error| error.to_string())?
        .block_on(async {
            let listener = tokio::net::TcpListener::bind(address)
                .await
                .map_err(|error| format!("{address}: {error}"))?;
            let bound = listener.local_addr().map_err(|error| error.to_string())?;
            println!("Swarmboard listens on http://{bound}/mcp");
            tokio::spawn(clean_up(store));
            let stop = async {
                let mut terminate =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                        .expect("signals work");
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = terminate.recv() => {}
                }
            };
            tokio::select! {
                result = axum::serve(listener, app) => result.map_err(|error| error.to_string()),
                () = stop => Ok(()),
            }
        })
}
