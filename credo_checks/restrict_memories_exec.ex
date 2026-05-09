defmodule GBrainCredo.RestrictMemoriesExec do
  @moduledoc """
  Custom Credo check that restricts callers of `GBrain.Memories.exec/2`
  to a small allowlist.

  `Memories.exec/2` shells into a Memory's runtime container. Its only
  legitimate role is the **operator escape hatch** — the
  `mix gbrain.brain.{exec,info,recreate}` debug surface.

  Anything else (write files, register clients, drive the gbrain CLI)
  should be an MCP tool call (`Memories.mcp_call/3`), not a shell-in.

  Add to the allowlist by editing `param_defaults` below or via the
  `:allowlist` entry in `.credo.exs`.
  """

  use Boundary, top_level?: true

  use Credo.Check,
    base_priority: :high,
    category: :warning,
    explanations: [
      check: """
      `GBrain.Memories.exec/2` is restricted to a small allowlist of
      operator-debug callers. New features should call MCP tools via
      `Memories.mcp_call/3` instead of shelling into the container.

      See the `exec/2` docstring in `lib/gbrain/memories.ex` for the
      legitimate role and the smell to avoid.
      """,
      params: [
        allowlist: "Modules permitted to call `GBrain.Memories.exec/2`."
      ]
    ],
    param_defaults: [
      allowlist: [
        "GBrain.Memories.Pairing",
        "Mix.Tasks.Gbrain.Brain.Exec",
        "Mix.Tasks.Gbrain.Brain.Info",
        "Mix.Tasks.Gbrain.Brain.Recreate"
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
         {{:., _, [{:__aliases__, meta, [:Memories]}, :exec]}, _, args} = ast,
         ctx
       )
       when is_list(args) do
    {ast, put_issue(ctx, issue_for(ctx, meta, "Memories"))}
  end

  defp walk(
         {{:., _, [{:__aliases__, meta, [:GBrain, :Memories]}, :exec]}, _, args} = ast,
         ctx
       )
       when is_list(args) do
    {ast, put_issue(ctx, issue_for(ctx, meta, "GBrain.Memories"))}
  end

  defp walk(ast, ctx), do: {ast, ctx}

  defp issue_for(ctx, meta, prefix) do
    format_issue(
      ctx,
      message:
        "Calls to `#{prefix}.exec/2` are restricted. Expose the behavior as " <>
          "an MCP tool call via `Memories.mcp_call/3` instead, or — if this is " <>
          "genuinely an operator-debug caller — extend the allowlist in " <>
          "`credo_checks/restrict_memories_exec.ex`.",
      trigger: "#{prefix}.exec",
      line_no: meta[:line],
      column: meta[:column]
    )
  end
end
