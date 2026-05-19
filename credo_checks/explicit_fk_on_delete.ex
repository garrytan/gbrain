defmodule GBrainCredo.ExplicitFkOnDelete do
  @moduledoc """
  Custom Credo check that fires when a migration declares a foreign
  key via `references/2` without an explicit `on_delete:` option.

  ## Why

  The brain-deletion bug from earlier in the project was an FK
  (`inference_usage.harness_id`) without the right `on_delete:` value
  — deleting a harness blew up on the constraint at runtime, after
  the user had clicked "Tear down." That whole class of "delete fails
  in prod because the FK silently fell through to the SQL default"
  goes away if every author has to make the on_delete choice
  explicitly at migration-write time.

  Today every existing `references(...)` in `priv/repo/migrations/`
  passes an explicit `on_delete:`. This check locks that invariant
  in so the next migration can't silently regress to the implicit
  `:nothing` default.

  ## What's flagged

      references(:users)                        # no opts at all
      references(:users, null: false)           # opts but no :on_delete

  ## What's accepted

      references(:users, on_delete: :delete_all)
      references(:users, on_delete: :nilify_all, null: true)
      references(:users, on_delete: :restrict)
      references(:users, on_delete: :nothing)   # explicit "block delete"

  Picking the right value is a judgment call (cascade vs nilify vs
  restrict); this check only enforces that the call is made
  consciously, not that any particular value is chosen.
  """

  use Boundary, top_level?: true

  use Credo.Check,
    base_priority: :high,
    category: :warning,
    explanations: [
      check: """
      `references/2` calls in migrations must pass `on_delete:`
      explicitly. The default is `:nothing`, which translates to a
      runtime constraint error when the parent row is later deleted —
      a failure that won't appear until the first cascade tries to
      tear down a real entity in prod.

      Pick a value that fits the relationship's lifecycle:

        * `:delete_all`  — child belongs to parent; clean them up
        * `:nilify_all`  — child has independent lifecycle; orphan it
        * `:restrict`    — block parent deletion while children exist
        * `:nothing`     — same as :restrict semantically, but
                           explicit (use this only if you genuinely
                           mean "DB rejects the delete")
      """
    ]

  @impl true
  def run(%SourceFile{} = source_file, params) do
    if migration?(source_file) do
      issue_meta = IssueMeta.for(source_file, params)
      Credo.Code.prewalk(source_file, &walk(&1, &2, issue_meta), [])
    else
      []
    end
  end

  defp migration?(%SourceFile{filename: filename}) do
    String.contains?(filename, "priv/repo/migrations/")
  end

  defp walk({:references, meta, args} = ast, issues, issue_meta) when is_list(args) do
    if explicit_on_delete?(args) do
      {ast, issues}
    else
      {ast, [issue_for(issue_meta, meta) | issues]}
    end
  end

  defp walk(ast, issues, _issue_meta), do: {ast, issues}

  defp explicit_on_delete?([_table]), do: false

  defp explicit_on_delete?([_table, opts]) when is_list(opts),
    do: Keyword.has_key?(opts, :on_delete)

  defp explicit_on_delete?(_other),
    # references/2 with non-literal opts (e.g. `references(:t, build_opts())`).
    # Can't statically prove on_delete is there; assume the author knew what
    # they were doing rather than flag a false positive.
    do: true

  defp issue_for(issue_meta, meta) do
    format_issue(
      issue_meta,
      message:
        "`references/2` is missing an explicit `on_delete:` option. " <>
          "Pick `:delete_all`, `:nilify_all`, `:restrict`, or `:nothing` " <>
          "deliberately — the silent SQL default (`:nothing`) is what blew " <>
          "up the harness-deletion path before.",
      trigger: "references",
      line_no: meta[:line],
      column: meta[:column]
    )
  end
end
