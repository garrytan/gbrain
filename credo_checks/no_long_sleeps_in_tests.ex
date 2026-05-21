defmodule GBrainCredo.NoLongSleepsInTests do
  @moduledoc """
  Custom Credo check that flags `Process.sleep/1` or `:timer.sleep/1`
  calls in `test/**/*.exs` with a literal duration greater than 100ms.

  ## Why

  Long sleeps in tests are a slow-suite anti-pattern. The most common
  shape is `:timer.sleep(1100)` before a second insert so its
  `inserted_at` is strictly later — the fix is to backdate the first
  row with `Repo.update_all(set: [inserted_at: …])` instead. Three
  such sleeps were responsible for 3.3s of unnecessary wall time
  before we removed them (see PR #178).

  The threshold is 100ms because legitimate timing-sensitive tests
  (debounce / cooldown / TTL probes) usually only need a few-ms
  margin. Anything bigger almost always means "I'm racing the wall
  clock" — and the fix is to inject the clock or backdate the data.

  ## What's flagged

      Process.sleep(1000)
      :timer.sleep(1_100)
      Process.sleep(500)

  ## What's accepted

      Process.sleep(50)            # under the threshold
      Process.sleep(@interval_ms)  # non-literal — author's call
      Process.sleep(interval())    # function call — same
      :timer.sleep(0)              # zero-yield, intentional

  Non-literal durations are accepted because the check can't tell
  what they'll evaluate to. Authors using a variable / function for
  the duration are presumed to have a reason.

  Disable on a specific line with a Credo annotation if you really
  must wait that long:

      # credo:disable-for-this-line GBrainCredo.NoLongSleepsInTests
      Process.sleep(2_000)

  ...along with a comment explaining why the sleep is the right tool.
  """

  use Boundary, top_level?: true

  use Credo.Check,
    base_priority: :high,
    category: :warning,
    explanations: [
      check: """
      Sleeps over 100ms in test code add real wall-time to every CI
      run and every local `mix test`. They almost always mean the
      test is racing the wall clock for ordering or expiry — both
      of which have non-sleep fixes:

        * Ordering by `inserted_at` — backdate the older row with
          `Repo.update_all(query, set: [inserted_at: past])`.
        * TTL / token expiry — inject the current time via an
          option on the minter (see `Token.mint` `:now` opt).
        * Polling for async work — `assert_receive`, `eventually/1`,
          or a deterministic message instead of `sleep + check`.

      If the sleep really is the right tool (rare — usually a
      benchmarking or scheduler-yielding test), disable this line:

          # credo:disable-for-this-line GBrainCredo.NoLongSleepsInTests
      """
    ]

  @threshold_ms 100

  @impl true
  def run(%SourceFile{} = source_file, params) do
    if test_file?(source_file) do
      issue_meta = IssueMeta.for(source_file, params)
      Credo.Code.prewalk(source_file, &walk(&1, &2, issue_meta), [])
    else
      []
    end
  end

  defp test_file?(%SourceFile{filename: filename}) do
    String.starts_with?(filename, "test/") and String.ends_with?(filename, "_test.exs")
  end

  # Process.sleep(literal_ms)
  defp walk(
         {{:., _, [{:__aliases__, meta, [:Process]}, :sleep]}, _, [ms]} = ast,
         issues,
         issue_meta
       )
       when is_integer(ms) do
    if ms > @threshold_ms do
      {ast, [issue_for(issue_meta, meta, "Process.sleep", ms) | issues]}
    else
      {ast, issues}
    end
  end

  # :timer.sleep(literal_ms)
  defp walk(
         {{:., _, [:timer, :sleep]}, meta, [ms]} = ast,
         issues,
         issue_meta
       )
       when is_integer(ms) do
    if ms > @threshold_ms do
      {ast, [issue_for(issue_meta, meta, ":timer.sleep", ms) | issues]}
    else
      {ast, issues}
    end
  end

  defp walk(ast, issues, _issue_meta), do: {ast, issues}

  defp issue_for(issue_meta, meta, fn_name, ms) do
    format_issue(
      issue_meta,
      message:
        "#{fn_name}(#{ms}) in a test — sleeps > #{@threshold_ms}ms slow the suite. " <>
          "If you're racing the wall clock for ordering/TTL, backdate the data " <>
          "or inject a clock. If the sleep really is the right tool, disable " <>
          "this line with a Credo annotation and explain why.",
      trigger: fn_name,
      line_no: meta[:line],
      column: meta[:column]
    )
  end
end
