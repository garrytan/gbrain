defmodule GBrain.CreditsTest do
  use GBrain.DataCase, async: true
  import GBrain.TestHelpers

  alias GBrain.Credits
  alias GBrain.Credits.{AllowancePeriod, CreditTransaction}
  alias GBrain.Harnesses
  alias GBrain.Orgs
  alias GBrain.Repo

  defp setup_brain(allowance_cents \\ 10_000) do
    org = org_fixture()
    harness = harness_fixture(org)
    {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_#{harness.id}", "explorer")

    # Mint an active period
    now = DateTime.utc_now()
    period_end = DateTime.add(now, 30, :day)

    {:ok, ent} =
      Repo.get_by(GBrain.Harnesses.Entitlement, harness_id: harness.id) |> then(&{:ok, &1})

    {:ok, period} =
      Credits.mint_period(ent, %{
        period_start_at: DateTime.add(now, -1, :hour),
        period_end_at: period_end,
        allowance_cents: allowance_cents,
        stripe_invoice_id: "in_test_#{harness.id}"
      })

    %{org: org, harness: harness, entitlement: ent, period: period}
  end

  describe "debit/3 — bucket priority" do
    test "drains allowance first when it has enough" do
      %{org: org, period: period} = setup_brain(10_000)

      assert {:ok, :allowance} = Credits.debit(period, org.id, 500)

      reloaded = Repo.get(AllowancePeriod, period.id)
      assert reloaded.consumed_cents == 500
      assert reloaded.allowance_cents == 10_000

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 0
    end

    test "falls through to customer credits when allowance can't cover" do
      %{org: org, period: period} = setup_brain(100)

      # Top up customer credits to $50
      org |> Ecto.Changeset.change(customer_credits_cents: 5000) |> Repo.update!()

      # Request a $2 debit — only $1 in allowance, must fall through
      assert {:ok, {:customer_credits, 4800}} = Credits.debit(period, org.id, 200)

      # Allowance untouched (the all-or-nothing rule: it has to fit fully)
      period_reloaded = Repo.get(AllowancePeriod, period.id)
      assert period_reloaded.consumed_cents == 0

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 4800
    end

    test "returns :insufficient_credit when both buckets are exhausted" do
      %{org: org, period: period} = setup_brain(100)
      # Customer credits at default 0

      assert {:error, :insufficient_credit} = Credits.debit(period, org.id, 200)

      period_reloaded = Repo.get(AllowancePeriod, period.id)
      assert period_reloaded.consumed_cents == 0

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 0
    end

    test "exact-fit debit drains allowance to zero, doesn't push negative" do
      %{org: org, period: period} = setup_brain(500)

      assert {:ok, :allowance} = Credits.debit(period, org.id, 500)
      reloaded = Repo.get(AllowancePeriod, period.id)
      assert reloaded.consumed_cents == 500

      # Next call — even $1 — has to fall through
      org |> Ecto.Changeset.change(customer_credits_cents: 1000) |> Repo.update!()
      assert {:ok, {:customer_credits, 900}} = Credits.debit(period, org.id, 100)
    end

    test "no active period → straight to customer credits" do
      org = org_fixture()
      org |> Ecto.Changeset.change(customer_credits_cents: 1000) |> Repo.update!()

      assert {:ok, {:customer_credits, 600}} = Credits.debit(nil, org.id, 400)
    end
  end

  describe "debit/3 — concurrency" do
    test "concurrent debits never push allowance negative (all-or-nothing rule)" do
      %{org: org, period: period} = setup_brain(1000)

      # Top up customer credits so fall-through is possible; we want to
      # verify allowance bucket itself can't double-drain.
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      # Each worker requests $5 — at $1000 allowance we should see 200
      # allowance hits and N-200 customer-credit hits, never an
      # over-drain on allowance. 250 workers proves both buckets
      # without blowing the sandbox connection queue.
      tasks =
        for _ <- 1..250 do
          Task.async(fn ->
            Ecto.Adapters.SQL.Sandbox.allow(GBrain.Repo, self(), self())
            Credits.debit(period, org.id, 5)
          end)
        end

      results = Task.await_many(tasks, 5_000)

      allowance_hits = Enum.count(results, &match?({:ok, :allowance}, &1))
      cc_hits = Enum.count(results, &match?({:ok, {:customer_credits, _}}, &1))

      assert allowance_hits == 200, "expected 200 allowance hits, got #{allowance_hits}"
      assert allowance_hits + cc_hits == 250

      period_reloaded = Repo.get(AllowancePeriod, period.id)
      # Exactly drained, never over
      assert period_reloaded.consumed_cents == 1000
      assert period_reloaded.consumed_cents <= period_reloaded.allowance_cents
    end
  end

  describe "mint_period/2" do
    test "creates a period with snapshotted allowance" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_x", "explorer")
      ent = Repo.get_by!(GBrain.Harnesses.Entitlement, harness_id: harness.id)

      now = DateTime.utc_now()

      {:ok, period} =
        Credits.mint_period(ent, %{
          period_start_at: now,
          period_end_at: DateTime.add(now, 30, :day),
          allowance_cents: 10_000,
          stripe_invoice_id: "in_abc"
        })

      assert period.allowance_cents == 10_000
      assert period.consumed_cents == 0
      assert period.entitlement_id == ent.id
      assert period.stripe_invoice_id == "in_abc"
    end

    test "rejects two periods with the same period_start_at on one entitlement" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_x", "explorer")
      ent = Repo.get_by!(GBrain.Harnesses.Entitlement, harness_id: harness.id)

      now = DateTime.utc_now()

      attrs = %{
        period_start_at: now,
        period_end_at: DateTime.add(now, 30, :day),
        allowance_cents: 10_000,
        stripe_invoice_id: nil
      }

      assert {:ok, _} = Credits.mint_period(ent, attrs)
      assert {:error, %Ecto.Changeset{}} = Credits.mint_period(ent, attrs)
    end
  end

  describe "current_period_for/1 — boundary handling" do
    test "returns the row whose [start, end) window contains now" do
      %{harness: harness, period: period} = setup_brain()

      assert %AllowancePeriod{id: id} = Credits.current_period_for(harness)
      assert id == period.id
    end

    test "returns nil when no row's window contains now" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_x", "explorer")
      ent = Repo.get_by!(GBrain.Harnesses.Entitlement, harness_id: harness.id)

      now = DateTime.utc_now()

      # Past period — already ended
      {:ok, _} =
        Credits.mint_period(ent, %{
          period_start_at: DateTime.add(now, -60, :day),
          period_end_at: DateTime.add(now, -30, :day),
          allowance_cents: 10_000,
          stripe_invoice_id: nil
        })

      # Future period — not yet started
      {:ok, _} =
        Credits.mint_period(ent, %{
          period_start_at: DateTime.add(now, 1, :day),
          period_end_at: DateTime.add(now, 31, :day),
          allowance_cents: 10_000,
          stripe_invoice_id: nil
        })

      assert Credits.current_period_for(harness) == nil
    end
  end

  describe "add_customer_credits/2" do
    test "deposits to balance + writes ledger row in one tx" do
      org = org_fixture()

      assert {:ok, %{balance_cents: 10_000, transaction: tx}} =
               Credits.add_customer_credits(org.id, %{
                 kind: "purchased",
                 amount_cents: 10_000,
                 source: "stripe_checkout",
                 idempotency_key: "pi_abc",
                 metadata: %{}
               })

      assert tx.kind == "purchased"
      assert tx.amount_cents == 10_000

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 10_000

      assert Repo.aggregate(CreditTransaction, :count) == 1
    end

    test "duplicate idempotency_key → no double-deposit" do
      org = org_fixture()

      attrs = %{
        kind: "purchased",
        amount_cents: 10_000,
        source: "stripe_checkout",
        idempotency_key: "pi_xyz",
        metadata: %{}
      }

      assert {:ok, %{balance_cents: 10_000}} = Credits.add_customer_credits(org.id, attrs)
      assert {:ok, :duplicate} = Credits.add_customer_credits(org.id, attrs)

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 10_000
    end
  end

  describe "reverse_deposit_for_dispute/2" do
    test "writes refund row + debits balance when charge matches a deposit" do
      org = org_fixture()

      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "purchased",
          amount_cents: 10_000,
          source: "stripe_checkout",
          idempotency_key: "pi:pi_disp_1",
          stripe_payment_intent_id: "pi_disp_1",
          stripe_charge_id: "ch_disp_1",
          metadata: %{}
        })

      assert {:ok, %{amount_cents: 10_000, balance_cents: 0}} =
               Credits.reverse_deposit_for_dispute("ch_disp_1", "dp_1")

      refund = Repo.get_by(CreditTransaction, idempotency_key: "dispute:dp_1")
      assert refund.kind == "refunded"
      assert refund.amount_cents == -10_000
      assert refund.source == "stripe_refund"
      assert refund.metadata["dispute_id"] == "dp_1"
    end

    test "no matching deposit → {:ok, :no_match}, no rows written" do
      assert {:ok, :no_match} = Credits.reverse_deposit_for_dispute("ch_nope", "dp_nope")
      assert Repo.aggregate(CreditTransaction, :count) == 0
    end

    test "second call with same dispute_id → {:ok, :duplicate}" do
      org = org_fixture()

      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "purchased",
          amount_cents: 5_000,
          source: "stripe_checkout",
          idempotency_key: "pi:pi_dup",
          stripe_payment_intent_id: "pi_dup",
          stripe_charge_id: "ch_dup",
          metadata: %{}
        })

      assert {:ok, %{}} = Credits.reverse_deposit_for_dispute("ch_dup", "dp_dup")
      assert {:ok, :duplicate} = Credits.reverse_deposit_for_dispute("ch_dup", "dp_dup")

      # Balance reflects exactly one reversal.
      assert Repo.get(Orgs.Org, org.id).customer_credits_cents == 0
      # Deposit + one refund row.
      assert Repo.aggregate(CreditTransaction, :count) == 2
    end
  end

  describe "record_inference/3 — multi-write across usage + daily + bucket" do
    test "allowance covers → stamps paid_from=allowance, bumps period + daily" do
      %{org: org, harness: harness, period: period} = setup_brain(10_000)

      {:ok, usage} =
        Credits.record_inference({:harness, harness.id}, base_attrs(), 50)

      assert usage.cost_cents == 50
      assert usage.paid_from == "allowance"
      assert usage.allowance_period_id == period.id

      period_reloaded = Repo.get(AllowancePeriod, period.id)
      assert period_reloaded.consumed_cents == 50

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 0

      daily = Repo.one(GBrain.Inference.Daily)
      assert daily.cost_cents == 50
      assert daily.call_count == 1
      assert daily.allowance_period_id == period.id
    end

    test "allowance exhausted → falls through to customer credits, paid_from=customer_credits" do
      %{org: org, harness: harness, period: period} = setup_brain(50)
      org |> Ecto.Changeset.change(customer_credits_cents: 1000) |> Repo.update!()

      # 100c request exceeds the $0.50 allowance, falls through
      {:ok, usage} =
        Credits.record_inference({:harness, harness.id}, base_attrs(), 100)

      assert usage.paid_from == "customer_credits"
      assert is_nil(usage.allowance_period_id)

      # Allowance untouched (all-or-nothing fall-through)
      assert Repo.get(AllowancePeriod, period.id).consumed_cents == 0

      org_reloaded = Repo.get(Orgs.Org, org.id)
      assert org_reloaded.customer_credits_cents == 900
    end

    test "both buckets empty → paid_from=platform, still records the call" do
      %{harness: harness, period: period} = setup_brain(50)
      # customer credits stays at 0

      {:ok, usage} =
        Credits.record_inference({:harness, harness.id}, base_attrs(), 100)

      assert usage.paid_from == "platform"
      assert is_nil(usage.allowance_period_id)
      assert usage.cost_cents == 100

      # No bucket moved
      assert Repo.get(AllowancePeriod, period.id).consumed_cents == 0

      # Daily still recorded (so we can audit overage)
      daily = Repo.one(GBrain.Inference.Daily)
      assert daily.cost_cents == 100
      assert daily.call_count == 1
    end

    test "BYOK call (paid_by_org_id non-nil) doesn't touch buckets, paid_from stays nil" do
      %{org: org, harness: harness, period: period} = setup_brain(10_000)

      attrs = base_attrs() |> Map.put(:paid_by_org_id, org.id)
      {:ok, usage} = Credits.record_inference({:harness, harness.id}, attrs, 50)

      assert usage.paid_by_org_id == org.id
      assert is_nil(usage.paid_from)
      assert is_nil(usage.allowance_period_id)

      # Allowance untouched
      assert Repo.get(AllowancePeriod, period.id).consumed_cents == 0

      # But daily IS recorded — we want BYOK calls in analytics too
      daily = Repo.one(GBrain.Inference.Daily)
      assert daily.cost_cents == 50
      assert daily.call_count == 1
    end

    test "second call on same day bumps the existing daily row (UPSERT)" do
      %{harness: harness, period: period} = setup_brain(10_000)

      {:ok, _} = Credits.record_inference({:harness, harness.id}, base_attrs(), 30)
      {:ok, _} = Credits.record_inference({:harness, harness.id}, base_attrs(), 70)

      assert Repo.aggregate(GBrain.Inference.Daily, :count) == 1
      daily = Repo.one(GBrain.Inference.Daily)
      assert daily.cost_cents == 100
      assert daily.call_count == 2

      # Period took both deductions
      assert Repo.get(AllowancePeriod, period.id).consumed_cents == 100
    end

    test "all three writes roll back as one transaction on usage insert failure" do
      %{harness: harness, period: period} = setup_brain(10_000)

      # Force a bad changeset: status not in @statuses
      bad_attrs = Map.put(base_attrs(), :status, "bogus")

      assert {:error, :usage, %Ecto.Changeset{}, _} =
               Credits.record_inference({:harness, harness.id}, bad_attrs, 50)

      # Nothing else touched
      assert Repo.aggregate(GBrain.Inference.Usage, :count) == 0
      assert Repo.aggregate(GBrain.Inference.Daily, :count) == 0
      assert Repo.get(AllowancePeriod, period.id).consumed_cents == 0
    end

    test "zero-cost call records usage + daily but doesn't touch buckets, paid_from nil" do
      %{harness: harness, period: period} = setup_brain(10_000)

      {:ok, usage} =
        Credits.record_inference({:harness, harness.id}, base_attrs(), 0)

      assert usage.cost_cents == 0
      assert is_nil(usage.paid_from)
      assert is_nil(usage.allowance_period_id)

      # Allowance untouched
      assert Repo.get(AllowancePeriod, period.id).consumed_cents == 0

      # Daily IS recorded — call_count matters even on zero-cost
      daily = Repo.one(GBrain.Inference.Daily)
      assert daily.cost_cents == 0
      assert daily.call_count == 1
    end
  end

  describe "pre_flight_check/2" do
    test ":ok when allowance has more than the minimum remaining" do
      %{harness: harness} = setup_brain(10_000)

      assert :ok = Credits.pre_flight_check({:harness, harness.id}, 100)
    end

    test ":ok when allowance is empty but customer credits cover the minimum" do
      %{org: org, harness: harness, period: period} = setup_brain(0)
      # Allowance drained to 0 by setting allowance_cents: 0 above
      assert AllowancePeriod.remaining_cents(period) == 0

      org |> Ecto.Changeset.change(customer_credits_cents: 500) |> Repo.update!()
      _ = org

      assert :ok = Credits.pre_flight_check({:harness, harness.id}, 100)
    end

    test ":insufficient when both buckets are below the minimum combined" do
      %{harness: harness} = setup_brain(50)
      # Customer credits stays at default 0
      # Combined: 50 < 100

      assert :insufficient = Credits.pre_flight_check({:harness, harness.id}, 100)
    end

    test ":insufficient when no active period and no customer credits" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_x", "explorer")

      # No period minted, no customer credits
      assert :insufficient = Credits.pre_flight_check({:harness, harness.id}, 10)
    end

    test "default minimum from app env is used when arg omitted" do
      %{harness: harness} = setup_brain(50)
      # default :pre_flight_min_cents is 10 → 50 covers it
      assert :ok = Credits.pre_flight_check({:harness, harness.id})
    end
  end

  defp base_attrs do
    %{
      provider: "anthropic",
      model: "claude-haiku-4-5",
      endpoint: "messages",
      duration_ms: 100,
      status: "ok",
      input_tokens: 100,
      output_tokens: 50
    }
  end
end
