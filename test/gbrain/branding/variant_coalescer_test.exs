defmodule GBrain.Branding.VariantCoalescerTest do
  use ExUnit.Case, async: true

  alias GBrain.Branding.VariantCoalescer

  setup do
    sup_name = :"task_sup_#{System.unique_integer([:positive])}"
    coa_name = :"coalescer_#{System.unique_integer([:positive])}"

    start_supervised!({Task.Supervisor, name: sup_name})
    pid = start_supervised!({VariantCoalescer, name: coa_name, task_supervisor: sup_name})

    %{server: coa_name, pid: pid}
  end

  describe "resolve/3" do
    test "runs work_fun exactly once for N concurrent callers on the same key", ctx do
      counter = :counters.new(1, [:atomics])

      work = fn ->
        :counters.add(counter, 1, 1)
        # tiny sleep so every caller piles on while one is in flight
        Process.sleep(50)
        {:ok, "BYTES"}
      end

      tasks =
        for _ <- 1..50 do
          Task.async(fn -> VariantCoalescer.resolve("k", work, server: ctx.server) end)
        end

      results = Task.await_many(tasks, 5_000)

      assert Enum.all?(results, &(&1 == {:ok, "BYTES"}))
      assert :counters.get(counter, 1) == 1
    end

    test "different keys run independently", ctx do
      counter = :counters.new(1, [:atomics])

      work = fn ->
        :counters.add(counter, 1, 1)
        Process.sleep(20)
        {:ok, "BYTES"}
      end

      tasks =
        for i <- 1..10 do
          Task.async(fn -> VariantCoalescer.resolve("k-#{i}", work, server: ctx.server) end)
        end

      _ = Task.await_many(tasks, 5_000)

      assert :counters.get(counter, 1) == 10
    end

    test "second call after completion re-runs the work", ctx do
      counter = :counters.new(1, [:atomics])

      work = fn ->
        :counters.add(counter, 1, 1)
        {:ok, "B"}
      end

      assert {:ok, "B"} = VariantCoalescer.resolve("k", work, server: ctx.server)
      assert {:ok, "B"} = VariantCoalescer.resolve("k", work, server: ctx.server)
      assert :counters.get(counter, 1) == 2
    end

    test "errors from work_fun are returned to every waiter", ctx do
      work = fn -> {:error, :upstream_died} end

      tasks =
        for _ <- 1..5 do
          Task.async(fn -> VariantCoalescer.resolve("err-key", work, server: ctx.server) end)
        end

      assert Task.await_many(tasks, 5_000) |> Enum.all?(&(&1 == {:error, :upstream_died}))
    end

    test "worker crash is surfaced as :worker_crashed", ctx do
      work = fn -> raise "boom" end

      results =
        for _ <- 1..5 do
          Task.async(fn -> VariantCoalescer.resolve("crash", work, server: ctx.server) end)
        end
        |> Task.await_many(5_000)

      assert Enum.all?(results, fn
               {:error, {:worker_crashed, _}} -> true
               _ -> false
             end)
    end

    test "worker exit (non-rescue) is surfaced as :worker_crashed", ctx do
      work = fn -> Process.exit(self(), :kaboom) end

      results =
        for _ <- 1..5 do
          Task.async(fn ->
            VariantCoalescer.resolve("exit", work, server: ctx.server)
          end)
        end
        |> Task.await_many(5_000)

      assert Enum.all?(results, fn
               {:error, {:worker_crashed, _}} -> true
               _ -> false
             end)
    end
  end
end
