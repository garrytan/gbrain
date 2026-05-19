defmodule GBrain.Security.TidewaveProdIsolationTest do
  @moduledoc """
  Pinned isolation guarantees for Tidewave. Tidewave is an MCP server
  that evals arbitrary Elixir against this BEAM — fine in dev, a Sev1
  in prod (the mothership holds Stripe/Anthropic/Google credentials
  and every customer's data). Two independent layers exclude it from
  the prod release; this test asserts both are still in place.

    1. `mix.exs` declares `tidewave` with `only: :dev`, so the module
       isn't compiled at all under `MIX_ENV=prod`.
    2. `lib/gbrain_web/endpoint.ex` wraps `plug Tidewave` in an
       `if Mix.env() == :dev` block, so even if the dep were promoted
       the plug wouldn't enter the prod pipeline.

  Either layer alone fails closed. This test makes weakening either
  one a loud test failure instead of a silent regression.
  """
  use ExUnit.Case, async: true

  @endpoint_path "lib/gbrain_web/endpoint.ex"

  test "mix.exs scopes :tidewave to only: :dev" do
    deps = Mix.Project.config()[:deps]
    tidewave = Enum.find(deps, fn dep -> elem(dep, 0) == :tidewave end)

    assert tidewave, "Tidewave dep missing from mix.exs"

    opts =
      case tidewave do
        {_, _, opts} when is_list(opts) -> opts
        {_, opts} when is_list(opts) -> opts
      end

    assert opts[:only] == :dev,
           "Tidewave must be declared `only: :dev` in mix.exs " <>
             "(got `only: #{inspect(opts[:only])}`). Allowing Tidewave " <>
             "into prod would expose an Elixir-eval HTTP endpoint on the " <>
             "mothership."
  end

  test "endpoint.ex wraps `plug Tidewave` in an `if Mix.env() == :dev` guard" do
    {:ok, ast} =
      @endpoint_path
      |> File.read!()
      |> Code.string_to_quoted(columns: true)

    plug_calls = collect_plug_tidewave(ast)
    assert plug_calls != [], "expected at least one `plug Tidewave` in #{@endpoint_path}"

    Enum.each(plug_calls, fn {:plug, _, _} = node ->
      assert inside_dev_guard?(ast, node),
             "every `plug Tidewave` in #{@endpoint_path} must sit inside an " <>
               "`if Mix.env() == :dev do ... end` block. Found one that isn't."
    end)
  end

  defp collect_plug_tidewave(ast) do
    {_, acc} =
      Macro.prewalk(ast, [], fn
        {:plug, _, [{:__aliases__, _, [:Tidewave]} | _]} = node, acc ->
          {node, [node | acc]}

        other, acc ->
          {other, acc}
      end)

    acc
  end

  defp inside_dev_guard?(ast, target_node) do
    {_, found?} =
      Macro.prewalk(ast, false, fn
        {:if, _, [condition, kw]} = node, false when is_list(kw) ->
          body = Keyword.get(kw, :do)

          if body && dev_env_check?(condition) && contains?(body, target_node) do
            {node, true}
          else
            {node, false}
          end

        other, acc ->
          {other, acc}
      end)

    found?
  end

  defp dev_env_check?({:==, _, [{{:., _, [{:__aliases__, _, [:Mix]}, :env]}, _, []}, :dev]}),
    do: true

  defp dev_env_check?({:==, _, [:dev, {{:., _, [{:__aliases__, _, [:Mix]}, :env]}, _, []}]}),
    do: true

  defp dev_env_check?(_), do: false

  defp contains?(haystack, needle) do
    {_, found?} =
      Macro.prewalk(haystack, false, fn
        ^needle, _ -> {needle, true}
        other, acc -> {other, acc}
      end)

    found?
  end
end
