**Services that gbrain reads by itself also work on the opt-in Rust engine: adding one, reading it with `gbrain sync`, and keeping what you wrote on its pages.**

- `gbrain sources add <id> --kind <service>` and `gbrain sync` do on the Rust engine what they do on PGLite and Postgres. Only the owner reads such a source until you run `gbrain sources federate <id>`.
- `gbrain autopilot` reads each service as often as it says, and waits when the service asks for a pause. `gbrain sources status` and `gbrain doctor` say how the last run went.
- What you write on a page stays, also when its service sends the page again. A page you remove for good isn't made again.
- A backup also has how far each service was read. After a restore, what came in since is read again, and no page is made twice.
- `gbrain engine move` and `gbrain engine back` take such a source along: how far it was read, its settings, and which pages you removed for good.
- A brain that an earlier version moved has the pages of such a source but doesn't read it. `gbrain sync` and `gbrain doctor` now name it and say how to take it along: `gbrain engine back`, then `gbrain engine move --to <new folder>`.
- `gbrain connectors auth`, `status` and `logout` work for Slack on the Rust engine too.
- WhatsApp isn't collected on the Rust engine yet, because its server doesn't receive the messages: `gbrain sync` there only saves what had arrived before the move.
- Contributed by @DaCal90 (reports and causes of twelve cases).
