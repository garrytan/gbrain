defmodule GBrainCredo.RestrictHarnessesExec do
  @moduledoc """
  Custom Credo check that restricts callers of `GBrain.Harnesses.exec/2`
  to a small allowlist.

  `Harnesses.exec/2` shells into a Harness's runtime container. Its two
  legitimate roles are documented on the function itself
  (`lib/gbrain/harnesses.ex`):

    * **Bootstrap channel** — pairing approval, which can't use the
      protocol because pairing is what authorizes the protocol.
    * **Operator escape hatch** — the `mix gbrain.brain.{exec,info,
      ask}` debug surface (rename to `gbrain.harness.*` deferred to
      Phase 3 of the Brain → Harness rename).

  Anything else (write files in `/data`, register crons, drive
  supervisord) should be an OpenClaw RPC, not a shell-in.

  Add to the allowlist by editing `param_defaults` below or via the
  `:allowlist` entry in `.credo.exs`.
  """

  use Boundary, top_level?: true

  use Credo.Check,
    base_priority: :high,
    category: :warning,
    explanations: [
      check: """
      `GBrain.Harnesses.exec/2` is restricted to a small allowlist of
      bootstrap + operator-debug callers. New features should expose
      their behavior as OpenClaw RPCs instead of shelling into the
      container.

      See the `exec/2` docstring in `lib/gbrain/harnesses.ex` for the
      legitimate roles and the smell to avoid.
      """,
      params: [
        allowlist: "Modules permitted to call `GBrain.Harnesses.exec/2`."
      ]
    ],
    param_defaults: [
      allowlist: [
        "GBrain.OpenClaw.Pairing",
        "Mix.Tasks.Gbrain.Brain.Exec",
        "Mix.Tasks.Gbrain.Brain.Info",
        "Mix.Tasks.Gbrain.Brain.Ask",
        "Mix.Tasks.Gbrain.EmailRecipe.Migrate"
      ]
    ]

  @impl true
  def run(%SourceFile{} = source_file, params) do
    ctx = Context.build(source_file, params, __MODULE__)

    if allowed?(source_file, ctx.params.allowlist) do
      []
    else
      result = Credo.Code.prewalk(source_file, &walk/2, ctx)
      result.issues
    end
  end

  defp allowed?(source_file, allowlist) do
    case top_level_module_name(source_file) do
      nil -> true
      name -> name in allowlist
    end
  end

  defp top_level_module_name(source_file) do
    case SourceFile.ast(source_file) do
      {:defmodule, _, _} = ast ->
        Credo.Code.Module.name(ast)

      {:__block__, _, children} ->
        Enum.find_value(children, fn
          {:defmodule, _, _} = mod -> Credo.Code.Module.name(mod)
          _ -> nil
        end)

      _ ->
        nil
    end
  end

  defp walk(
         {{:., _, [{:__aliases__, meta, [:Harnesses]}, :exec]}, _, args} = ast,
         ctx
       )
       when is_list(args) do
    {ast, put_issue(ctx, issue_for(ctx, meta, "Harnesses"))}
  end

  defp walk(
         {{:., _, [{:__aliases__, meta, [:GBrain, :Harnesses]}, :exec]}, _, args} = ast,
         ctx
       )
       when is_list(args) do
    {ast, put_issue(ctx, issue_for(ctx, meta, "GBrain.Harnesses"))}
  end

  defp walk(ast, ctx), do: {ast, ctx}

  defp issue_for(ctx, meta, prefix) do
    format_issue(
      ctx,
      message:
        "Calls to `#{prefix}.exec/2` are restricted. Expose the behavior as " <>
          "an OpenClaw RPC instead, or — if this is genuinely a bootstrap or " <>
          "operator-debug caller — extend the allowlist in " <>
          "`credo_checks/restrict_harnesses_exec.ex`.",
      trigger: "#{prefix}.exec",
      line_no: meta[:line],
      column: meta[:column]
    )
  end
end
