# Slow tests that hit real Docker / external systems are tagged
# `:integration` and skipped by default — `mix test` stays fast.
# Run them explicitly with `mix test --include integration`.
ExUnit.start(exclude: [:integration])
Ecto.Adapters.SQL.Sandbox.mode(GBrain.Repo, :manual)

# NimbleOwnership server backing GBrain.Harnesses.OpenClaw.Notes.StubClient.
# Started here (not in a fixture) so concurrent tests share one
# registry without racing on its boot.
{:ok, _} = GBrain.Harnesses.OpenClaw.Notes.StubClient.start_link()
