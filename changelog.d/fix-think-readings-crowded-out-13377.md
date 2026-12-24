**`gbrain think` keeps a company's readings when many newer notes follow them.**

### Fixed
- Asked how something changed, `gbrain think` gives the model the dated readings and events it has for a person or company. It looked for them among the newest 100 facts of any kind, so 100 newer facts of other kinds pushed them all out, and the model answered without them and without a warning. It now reads up to 100 readings and up to 100 events on their own.

Contributed by @DaCal90 (#13377, the `think` part).
