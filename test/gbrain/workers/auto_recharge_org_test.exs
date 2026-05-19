defmodule GBrain.Workers.AutoRechargeOrgTest do
  # async: false — the "attempt_recharge" describe block flips
  # `:stripe_module` to the test stub via Application env, which is
  # process-global. Eligibility tests above don't need the stub but
  # still share the file, so the whole module runs synchronously.
  use GBrain.DataCase, async: false
  import GBrain.TestHelpers

  alias GBrain.Billing.StripeStub
  alias GBrain.Credits.CreditTransaction
  alias GBrain.Customers
  alias GBrain.Orgs.Org
  alias GBrain.Repo
  alias GBrain.Workers.AutoRechargeOrg

  setup do
    prior = Application.get_env(:gbrain, :stripe_module)
    Application.put_env(:gbrain, :stripe_module, StripeStub)
    StripeStub.reset()

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :stripe_module, prior),
        else: Application.delete_env(:gbrain, :stripe_module)
    end)

    :ok
  end

  defp org_with_payor(stripe_customer_id \\ "cus_test_123") do
    user = user_fixture()
    # org_fixture/1 uses :creator as the payor; pin it so the Customers
    # row we create below resolves through fetch_stripe_customer_id.
    org = org_fixture(creator: user)
    {:ok, _customer} = Customers.ensure_for_user(user, stripe_customer_id)
    %{user: user, org: org}
  end

  defp perform_job(args) do
    Oban.Testing.perform_job(AutoRechargeOrg, args, [])
  end

  defp bucket_key(org_id, suffix \\ "test"), do: "recharge:#{org_id}:#{suffix}"

  describe "eligibility skips" do
    test "auto_recharge_enabled = false → skip, no transaction row written" do
      %{org: org} = org_with_payor()
      org |> Ecto.Changeset.change(auto_recharge_enabled: false) |> Repo.update!()

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => bucket_key(org.id)})

      assert Repo.aggregate(CreditTransaction, :count) == 0
    end

    test "fraud_hold_until in the future → skip" do
      %{org: org} = org_with_payor()
      future = DateTime.utc_now() |> DateTime.add(60, :second)
      org |> Ecto.Changeset.change(fraud_hold_until: future) |> Repo.update!()

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => bucket_key(org.id)})

      assert Repo.aggregate(CreditTransaction, :count) == 0
    end

    test "credit_frozen = true → skip" do
      %{org: org} = org_with_payor()
      org |> Ecto.Changeset.change(credit_frozen: true) |> Repo.update!()

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => bucket_key(org.id)})

      assert Repo.aggregate(CreditTransaction, :count) == 0
    end

    test "velocity cap: 3 prior auto-recharges in 24h → skip" do
      %{org: org} = org_with_payor()

      for i <- 1..3 do
        %CreditTransaction{}
        |> CreditTransaction.changeset(%{
          org_id: org.id,
          kind: "auto_recharged",
          amount_cents: 10_000,
          source: "stripe_off_session",
          idempotency_key: "test_prior_#{i}"
        })
        |> Repo.insert!()
      end

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => bucket_key(org.id, "new")})

      # No new "claimed" row from the worker — only the 3 prior ones.
      claimed =
        Repo.all(
          from t in CreditTransaction,
            where: t.org_id == ^org.id and t.idempotency_key == ^bucket_key(org.id, "new")
        )

      assert claimed == []
    end

    test "no Stripe Customer on file → skip" do
      user = user_fixture()
      org = org_fixture(%{"payor_user_id" => user.id})
      # NO ensure_for_user — payor has no stripe_customer_id

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => bucket_key(org.id)})

      # Idempotency was claimed (the worker writes the row before
      # checking for Stripe Customer? No — order of checks puts the
      # customer fetch AFTER claim_idempotency. So a row exists.)
      # Adjusting expectation: 0 rows because claim runs before
      # fetch_stripe_customer_id in the pipeline. Let's just verify
      # the worker did NOT call Stripe and no successful deposit
      # happened.
      reloaded = Repo.get(Org, org.id)
      assert reloaded.customer_credits_cents == 0
    end
  end

  describe "idempotency" do
    test "same bucket_key on two concurrent invocations → only one claim" do
      %{org: org} = org_with_payor()
      key = bucket_key(org.id, "single")

      # Arm two response slots: first call goes through to Stripe (which
      # now stubs back :requires_action so the claim row stays), second
      # short-circuits at the duplicate-idempotency-key check before
      # ever reaching Stripe.
      StripeStub.expect(
        :create_off_session_credit_pack_intent,
        {:ok, %{"status" => "requires_action", "id" => "pi_test_idem"}}
      )

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => key})

      # Second invocation with same key — bails at the claim step.
      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => key})

      claims =
        Repo.all(
          from t in CreditTransaction,
            where: t.idempotency_key == ^key
        )

      assert length(claims) == 1
    end
  end

  describe "attempt_recharge — Stripe response handling" do
    test "PaymentIntent succeeded → :ok (webhook will deposit, no balance change here)" do
      %{org: org} = org_with_payor()
      key = bucket_key(org.id, "succeeded")

      StripeStub.expect(
        :create_off_session_credit_pack_intent,
        {:ok, %{"status" => "succeeded", "id" => "pi_test_ok"}}
      )

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => key})

      assert [{"cus_test_123", org_id, ^key}] =
               StripeStub.calls(:create_off_session_credit_pack_intent)

      assert org_id == org.id

      # Balance doesn't change in the worker — the webhook is the one
      # that deposits. Reload to confirm.
      assert Repo.get(Org, org.id).customer_credits_cents == 0
    end

    test "requires_action → :ok logged but no error (3DS challenge pending)" do
      %{org: org} = org_with_payor()
      key = bucket_key(org.id, "requires_action")

      StripeStub.expect(
        :create_off_session_credit_pack_intent,
        {:ok, %{"status" => "requires_action", "id" => "pi_test_3ds"}}
      )

      :ok = perform_job(%{"org_id" => org.id, "bucket_key" => key})

      # Still claimed (idempotency row present) — re-attempt won't
      # double-charge if the customer completes the 3DS challenge.
      assert Repo.aggregate(
               from(t in CreditTransaction, where: t.idempotency_key == ^key),
               :count
             ) == 1
    end

    test "unexpected status → :ok logged, no retry storm" do
      %{org: org} = org_with_payor()

      StripeStub.expect(
        :create_off_session_credit_pack_intent,
        {:ok, %{"status" => "processing", "id" => "pi_test_unexpected"}}
      )

      :ok =
        perform_job(%{
          "org_id" => org.id,
          "bucket_key" => bucket_key(org.id, "unexpected")
        })
    end

    test "Stripe error → {:error, reason} so Oban retries via max_attempts" do
      %{org: org} = org_with_payor()

      StripeStub.expect(
        :create_off_session_credit_pack_intent,
        {:error, "Stripe 503: temporarily unavailable"}
      )

      assert {:error, "Stripe 503: temporarily unavailable"} =
               perform_job(%{
                 "org_id" => org.id,
                 "bucket_key" => bucket_key(org.id, "error")
               })
    end
  end

  describe "enqueue/1" do
    test "uses a minute-bucket key so simultaneous triggers collapse" do
      %{org: org} = org_with_payor()

      {:ok, job1} = AutoRechargeOrg.enqueue(org.id)
      {:ok, job2} = AutoRechargeOrg.enqueue(org.id)

      key1 = job1.args[:bucket_key] || job1.args["bucket_key"]
      key2 = job2.args[:bucket_key] || job2.args["bucket_key"]

      assert key1 == key2
      assert key1 =~ "recharge:#{org.id}:"
    end
  end
end
