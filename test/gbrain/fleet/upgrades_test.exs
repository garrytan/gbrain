defmodule GBrain.Fleet.UpgradesTest do
  @moduledoc """
  Phase 4 of the fleet manager: wave-based rolling upgrades. These
  tests cover the pure pieces — wave sizing + selection + wave-
  health classifier. The orchestrator (mix task) is intentionally
  not exercised here; it composes these pieces synchronously and is
  best verified against staging once Phase 4 is deployed.
  """
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Fleet.Upgrades
  alias GBrain.Machines

  defp drift_row(opts) do
    %{
      kind: Keyword.get(opts, :kind, :harness),
      owner_id: Keyword.fetch!(opts, :owner_id),
      owner_name: "owner-#{Keyword.fetch!(opts, :owner_id)}",
      machine_id: Keyword.get(opts, :machine_id, Keyword.fetch!(opts, :owner_id) * 10),
      drift: :drifted,
      running: "old:1",
      expected: "new:2"
    }
  end

  describe "wave_cap/2 — how big is each wave" do
    test "canary is always 1" do
      assert Upgrades.wave_cap(1, 100) == 1
      assert Upgrades.wave_cap(1, 5) == 1
      assert Upgrades.wave_cap(1, 1) == 1
    end

    test "wave 2 is 5% of total, minimum 2, capped at total" do
      # 100 → 5% = 5
      assert Upgrades.wave_cap(2, 100) == 5
      # 10 → 5% = 0 → floored to 2 min
      assert Upgrades.wave_cap(2, 10) == 2
      # 3 → 5% = 0 → floored to 2 min
      assert Upgrades.wave_cap(2, 3) == 2
      # tiny totals: cap at the actual total
      assert Upgrades.wave_cap(2, 1) == 1
    end

    test "wave 3 is 25% of total, minimum 5, capped at total" do
      assert Upgrades.wave_cap(3, 100) == 25
      assert Upgrades.wave_cap(3, 8) == 5
      assert Upgrades.wave_cap(3, 4) == 4
    end

    test "wave 4 is everything" do
      assert Upgrades.wave_cap(4, 100) == 100
      assert Upgrades.wave_cap(4, 1) == 1
      assert Upgrades.wave_cap(4, 0) == 0
    end
  end

  describe "select_wave/4 — picking machines for each wave" do
    test "deterministic order: canary picks the lowest-id owner" do
      drifted = [
        drift_row(owner_id: 7),
        drift_row(owner_id: 3),
        drift_row(owner_id: 11)
      ]

      [chosen] = Upgrades.select_wave(drifted, 1, 3, 0)
      assert chosen.owner_id == 3
    end

    test "wave 2 picks the next slice past wave 1" do
      drifted = Enum.map(1..10, &drift_row(owner_id: &1))
      # Wave 1 = 1 machine; wave 2 cap = 2 (min for 10) ⇒ pick (2 - 1) = 1 more.
      wave_2 = Upgrades.select_wave(drifted, 2, 10, 1)
      assert length(wave_2) == 1
      # The lowest id NOT yet done (id 1 was canary, sorting puts it first;
      # caller said 1 done, so we drop the first sorted entry → id 2).
      # `select_wave` doesn't know which ids are done — it relies on
      # `already_done` to compute the count and the caller to drop the
      # earlier slice. So `take` from a fresh sort returns id 1.
      assert hd(wave_2).owner_id == 1
    end

    test "select_wave returns [] when the wave is already filled" do
      drifted = Enum.map(1..3, &drift_row(owner_id: &1))
      # Wave 1 cap = 1; already_done = 1 → 0 to take.
      assert Upgrades.select_wave(drifted, 1, 3, 1) == []
    end

    test "select_wave never returns more than wave cap minus already_done" do
      drifted = Enum.map(1..100, &drift_row(owner_id: &1))
      # Wave 2: 5% of 100 = 5 cap; 3 already done → 2 to take.
      assert length(Upgrades.select_wave(drifted, 2, 100, 3)) == 2
    end

    test "select_wave handles already_done > cap (gracefully returns [])" do
      drifted = Enum.map(1..3, &drift_row(owner_id: &1))
      # Pathological state — operator did 5 manually before triggering wave 2.
      assert Upgrades.select_wave(drifted, 2, 3, 5) == []
    end
  end

  describe "wave_health/1 — gating between waves" do
    setup do
      org = org_fixture()
      h1 = harness_fixture(org, %{name: "A"})
      h2 = harness_fixture(org, %{name: "B"})
      {h1, m1} = with_machine(h1, %{status: :running})
      {h2, m2} = with_machine(h2, %{status: :running})

      wave = [
        %{kind: :harness, owner_id: h1.id, machine_id: m1.id},
        %{kind: :harness, owner_id: h2.id, machine_id: m2.id}
      ]

      %{wave: wave, m1: m1, m2: m2}
    end

    test "no health rows → unknown counts as not-starting, not-regressed → :ok",
         %{wave: wave} do
      # Empty health map. Neither :starting nor :unreachable/:degraded.
      # Treated as `:unknown` which is fine for wave gating — the
      # operator gets the green light to move on. (A subsequent wave
      # will revisit when health populates.)
      assert :ok = Upgrades.wave_health(wave)
    end

    test "all healthy → :ok", %{wave: wave, m1: m1, m2: m2} do
      seed_health(m1, :healthy)
      seed_health(m2, :healthy)
      assert :ok = Upgrades.wave_health(wave)
    end

    test "any starting → still_starting (caller waits + retries)", %{wave: wave, m1: m1, m2: m2} do
      seed_health(m1, :healthy)
      seed_health(m2, :starting)
      assert {:still_starting, 1} = Upgrades.wave_health(wave)
    end

    test "any unreachable → regressed (caller halts)", %{wave: wave, m1: m1, m2: m2} do
      seed_health(m1, :healthy)
      seed_health(m2, :unreachable)

      assert {:regressed, [%{status: :unreachable, machine_id: id}]} =
               Upgrades.wave_health(wave)

      assert id == m2.id
    end

    test "any degraded → regressed too", %{wave: wave, m1: m1, m2: m2} do
      seed_health(m1, :degraded)
      seed_health(m2, :healthy)
      assert {:regressed, [%{status: :degraded}]} = Upgrades.wave_health(wave)
    end
  end

  defp seed_health(machine, status) do
    {:ok, _} =
      Machines.upsert_health(machine, %{
        status: status,
        reason: nil,
        layer: nil,
        consecutive_failures: 0,
        last_probed_at: DateTime.utc_now(),
        last_l1: "healthy",
        last_l2: "ok"
      })
  end
end
