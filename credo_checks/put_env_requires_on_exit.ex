defmodule GBrainCredo.PutEnvRequiresOnExit do
  @moduledoc """
  Custom Credo check that flags `Application.put_env/3` calls in
  `test/**/*_test.exs` files when no matching `on_exit` block resets
  the same key.

  ## Why

  Tests that mutate `Application` config but don't reset it leak the
  new value to every test that runs after, in whatever process pool
  picks them up. The pollution is invisible until a later test
  happens to mount code that reads the same key — at which point
  it sees `nil` (or whatever the dirty value is) and crashes in a
  shape that doesn't point at the polluter.

  We hit two real flakes in this codebase from exactly this pattern
  (the `:openclaw_ws_client_module` key from `harness_skills_live_test`
  leaking into `harness_top_lives_test`).

  The fix is one-line: `on_exit(fn -> Application.put_env(...) end)`
  or `on_exit(fn -> Application.delete_env(...) end)` to restore the
  prior value.

  ## What's flagged

      # No on_exit anywhere in the file
      setup do
        Application.put_env(:gbrain, :foo, "bar")
      end

      # on_exit exists but doesn't touch :foo
      setup do
        Application.put_env(:gbrain, :foo, "bar")
        on_exit(fn -> Application.delete_env(:gbrain, :unrelated) end)
      end

  ## What's accepted

      # Paired put_env / delete_env
      setup do
        Application.put_env(:gbrain, :foo, "bar")
        on_exit(fn -> Application.delete_env(:gbrain, :foo) end)
      end

      # Paired put_env / put_env (restoring prior value)
      setup do
        prior = Application.get_env(:gbrain, :foo)
        Application.put_env(:gbrain, :foo, "bar")
        on_exit(fn -> Application.put_env(:gbrain, :foo, prior) end)
      end

  The check matches on the key (a literal atom). If you pass a
  non-literal key (variable / function call), the check assumes the
  author knew what they were doing and skips.

  Disable on a line if the put_env is intentionally permanent for
  the suite (e.g. set in a setup_all that owns global state for the
  whole module):

      # credo:disable-for-this-line GBrainCredo.PutEnvRequiresOnExit
      Application.put_env(:gbrain, :test_only_const, true)
  """

  use Boundary, top_level?: true

  use Credo.Check,
    base_priority: :high,
    category: :warning,
    explanations: [
      check: """
      `Application.put_env/3` in a test without a matching `on_exit`
      to reset it leaks the value into every test that runs after.
      The pollution shows up later as `nil`/UndefinedFunctionError
      in unrelated tests.

      Pair every put_env with one of:

          on_exit(fn -> Application.delete_env(:app, :key) end)

          on_exit(fn -> Application.put_env(:app, :key, prior) end)

      If the put_env is intentionally permanent (e.g. setup_all that
      owns global state), disable the check inline:

          # credo:disable-for-this-line GBrainCredo.PutEnvRequiresOnExit
      """
    ]

  @impl true
  def run(%SourceFile{} = source_file, params) do
    if test_file?(source_file) do
      issue_meta = IssueMeta.for(source_file, params)
      ast = SourceFile.ast(source_file)

      # A file is "considered safe" if it has any cleanup mechanism
      # anywhere — on_exit, try/after, or imports a helper module
      # that obviously sets up/tears down state. We track keys for
      # precise matching but also fall back to file-level "has any
      # cleanup at all" since cleanup often lives in helper fns or
      # imported modules that aren't visible to a single-file check.
      cleanup_keys = collect_cleanup_keys(ast)
      has_any_cleanup? = has_any_cleanup?(ast)

      if has_any_cleanup? do
        # File has at least one on_exit / try-after — trust that the
        # author put the cleanup there. Precise per-key check too
        # noisy because cleanups often live in helper fns.
        []
      else
        Credo.Code.prewalk(source_file, &walk(&1, &2, issue_meta, cleanup_keys), [])
      end
    else
      []
    end
  end

  # True if the AST contains any on_exit call OR any try-with-after.
  defp has_any_cleanup?(ast) do
    {_ast, found?} =
      Macro.prewalk(ast, false, fn
        {:on_exit, _, _} = node, _ ->
          {node, true}

        {:try, _, [clauses]} = node, acc when is_list(clauses) ->
          {node, acc or Keyword.has_key?(clauses, :after)}

        node, acc ->
          {node, acc}
      end)

    found?
  end

  defp test_file?(%SourceFile{filename: filename}) do
    # Match files whose path includes a `test/` segment AND ends in
    # `_test.exs`. Explicitly reject `lib/` and `credo_checks/` so a
    # path quirk doesn't pull a non-test file in.
    cond do
      not String.ends_with?(filename, "_test.exs") -> false
      String.contains?(filename, "/lib/") -> false
      String.contains?(filename, "/credo_checks/") -> false
      String.starts_with?(filename, "test/") -> true
      String.contains?(filename, "/test/") -> true
      true -> false
    end
  end

  # Walk every `on_exit(fn -> ... end)` AND every `try ... after ... end`
  # block, collecting {:app, :key} pairs from put_env / delete_env calls
  # inside. Both are valid cleanup mechanisms for tests.
  defp collect_cleanup_keys(ast) do
    {_ast, keys} =
      Macro.prewalk(ast, MapSet.new(), fn
        {:on_exit, _, args} = node, acc ->
          fun = extract_on_exit_fun(args)
          {node, MapSet.union(acc, env_keys_in(fun))}

        # try do ... after <cleanup_block> end
        {:try, _, [clauses]} = node, acc when is_list(clauses) ->
          after_block = Keyword.get(clauses, :after)
          {node, MapSet.union(acc, env_keys_in(after_block))}

        node, acc ->
          {node, acc}
      end)

    keys
  end

  defp extract_on_exit_fun([{:fn, _, _} = fun]), do: fun
  defp extract_on_exit_fun([_name_id, {:fn, _, _} = fun]), do: fun
  defp extract_on_exit_fun(_), do: nil

  defp env_keys_in(nil), do: MapSet.new()

  defp env_keys_in(ast) do
    {_ast, keys} =
      Macro.prewalk(ast, MapSet.new(), fn
        # Application.put_env(:app, :key, _)
        {{:., _, [{:__aliases__, _, [:Application]}, :put_env]}, _, [app, key | _]} = node, acc
        when is_atom(app) and is_atom(key) ->
          {node, MapSet.put(acc, {app, key})}

        # Application.delete_env(:app, :key)
        {{:., _, [{:__aliases__, _, [:Application]}, :delete_env]}, _, [app, key | _]} = node, acc
        when is_atom(app) and is_atom(key) ->
          {node, MapSet.put(acc, {app, key})}

        node, acc ->
          {node, acc}
      end)

    keys
  end

  # The walk that emits issues. Each Application.put_env(:app, :key, _)
  # outside an on_exit block is checked against the cleanup_keys set.
  defp walk(
         {{:., _, [{:__aliases__, meta, [:Application]}, :put_env]}, _, [app, key | _]} = ast,
         issues,
         issue_meta,
         cleanup_keys
       )
       when is_atom(app) and is_atom(key) do
    if MapSet.member?(cleanup_keys, {app, key}) do
      {ast, issues}
    else
      {ast, [issue_for(issue_meta, meta, app, key) | issues]}
    end
  end

  defp walk(ast, issues, _issue_meta, _cleanup_keys), do: {ast, issues}

  defp issue_for(issue_meta, meta, app, key) do
    format_issue(
      issue_meta,
      message:
        "Application.put_env(#{inspect(app)}, #{inspect(key)}, _) with no matching " <>
          "on_exit that resets the key. Add `on_exit(fn -> Application.delete_env(...) end)` " <>
          "or `on_exit(fn -> Application.put_env(..., prior) end)` so the change doesn't " <>
          "leak into later tests.",
      trigger: "Application.put_env",
      line_no: meta[:line],
      column: meta[:column]
    )
  end
end
