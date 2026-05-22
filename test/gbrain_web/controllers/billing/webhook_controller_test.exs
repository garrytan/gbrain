defmodule GBrainWeb.Billing.WebhookControllerTest do
  # async: false — the "signature verification" describe mutates
  # `Application.put_env(:gbrain, :stripe, ...)`, which is process-
  # global. Running async would leak the signing-required state into
  # concurrent tests in this file and cause spurious 400s.
  use GBrainWeb.ConnCase, async: false
  import GBrain.TestHelpers

  alias GBrain.Credits.{AllowancePeriod, CreditTransaction, StripeWebhookEvent}
  alias GBrain.Harnesses
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Repo

  defp setup_brain_with_sub(sub_id) do
    org = org_fixture()
    harness = harness_fixture(org)
    {:ok, _ent} = Harnesses.record_entitlement(harness, sub_id, "explorer")
    ent = Repo.get_by!(Entitlement, harness_id: harness.id)
    %{org: org, harness: harness, entitlement: ent}
  end

  defp post_event(conn, event, raw_body \\ nil) do
    body = raw_body || Jason.encode!(event)

    conn
    |> put_req_header("content-type", "application/json")
    |> post(~p"/billing/webhooks/stripe", body)
  end

  defp invoice_event(type, sub_id, opts \\ []) do
    period_start = Keyword.get(opts, :period_start, 1_700_000_000)
    period_end = Keyword.get(opts, :period_end, 1_700_000_000 + 30 * 24 * 60 * 60)
    invoice_id = Keyword.get(opts, :invoice_id, "in_test_#{System.unique_integer([:positive])}")
    event_id = Keyword.get(opts, :event_id, "evt_test_#{System.unique_integer([:positive])}")

    %{
      "id" => event_id,
      "type" => type,
      "data" => %{
        "object" => %{
          "id" => invoice_id,
          "subscription" => sub_id,
          "period_start" => period_start,
          "period_end" => period_end
        }
      }
    }
  end

  describe "invoice.upcoming" do
    test "mints a new allowance period from the entitlement's allowance_cents", %{conn: conn} do
      %{entitlement: ent} = setup_brain_with_sub("sub_upc_1")

      conn = post_event(conn, invoice_event("invoice.upcoming", "sub_upc_1"))

      assert conn.status == 200

      period = Repo.one(AllowancePeriod)
      assert period.entitlement_id == ent.id
      assert period.allowance_cents == ent.allowance_cents
      assert period.consumed_cents == 0
      assert period.stripe_invoice_id =~ "in_test_"
    end

    test "no entitlement for the subscription → ack 200, no period minted", %{conn: conn} do
      conn = post_event(conn, invoice_event("invoice.upcoming", "sub_does_not_exist"))

      assert conn.status == 200
      assert Repo.aggregate(AllowancePeriod, :count) == 0
    end
  end

  describe "invoice.paid" do
    test "marks an existing upcoming period paid (find-or-mark)", %{conn: conn} do
      %{entitlement: ent} = setup_brain_with_sub("sub_paid_1")

      # First the upcoming event creates the row
      _ = post_event(conn, invoice_event("invoice.upcoming", "sub_paid_1", invoice_id: "in_A"))

      # Then the paid event uses the same period_start
      conn =
        post_event(
          build_conn(),
          invoice_event("invoice.paid", "sub_paid_1", invoice_id: "in_B")
        )

      assert conn.status == 200
      assert Repo.aggregate(AllowancePeriod, :count) == 1

      period = Repo.one(AllowancePeriod)
      assert period.entitlement_id == ent.id
      assert period.stripe_invoice_id == "in_B"
    end

    test "first paid invoice sets fraud_hold_until on the org", %{conn: conn} do
      %{org: org} = setup_brain_with_sub("sub_paid_2")

      _ = post_event(conn, invoice_event("invoice.paid", "sub_paid_2"))

      reloaded = Repo.get(GBrain.Orgs.Org, org.id)
      assert %DateTime{} = reloaded.fraud_hold_until
    end

    test "second paid invoice does NOT reset fraud_hold_until", %{conn: conn} do
      %{org: org} = setup_brain_with_sub("sub_paid_3")

      _ = post_event(conn, invoice_event("invoice.paid", "sub_paid_3", invoice_id: "in_1"))
      org_after_first = Repo.get(GBrain.Orgs.Org, org.id)

      # Different invoice = different period start = new period row,
      # but fraud_hold should still be set to the first invoice's time.
      _ =
        post_event(
          build_conn(),
          invoice_event(
            "invoice.paid",
            "sub_paid_3",
            invoice_id: "in_2",
            period_start: 1_700_000_000 + 30 * 24 * 60 * 60,
            period_end: 1_700_000_000 + 60 * 24 * 60 * 60
          )
        )

      org_after_second = Repo.get(GBrain.Orgs.Org, org.id)

      assert DateTime.compare(
               org_after_first.fraud_hold_until,
               org_after_second.fraud_hold_until
             ) == :eq
    end
  end

  describe "idempotency" do
    test "duplicate event_id is dropped — no double-mint", %{conn: conn} do
      _ = setup_brain_with_sub("sub_dup")
      event = invoice_event("invoice.upcoming", "sub_dup", event_id: "evt_unique")

      conn_1 = post_event(conn, event)
      conn_2 = post_event(build_conn(), event)

      assert conn_1.status == 200
      assert conn_2.status == 200
      assert Jason.decode!(conn_2.resp_body)["duplicate"] == true

      assert Repo.aggregate(AllowancePeriod, :count) == 1
      assert Repo.aggregate(StripeWebhookEvent, :count) == 1
    end
  end

  describe "payment_intent.succeeded" do
    test "credit_pack intent deposits to customer_credits and writes ledger", %{conn: conn} do
      org = org_fixture()

      event = %{
        "id" => "evt_pi_ok",
        "type" => "payment_intent.succeeded",
        "data" => %{
          "object" => %{
            "id" => "pi_abc",
            "amount_received" => 10_000,
            "customer" => "cus_xyz",
            "metadata" => %{
              "kind" => "credit_pack",
              "org_id" => Integer.to_string(org.id),
              "source" => "checkout"
            }
          }
        }
      }

      conn = post_event(conn, event)
      assert conn.status == 200

      reloaded = Repo.get(GBrain.Orgs.Org, org.id)
      assert reloaded.customer_credits_cents == 10_000

      tx = Repo.one(CreditTransaction)
      assert tx.kind == "purchased"
      assert tx.amount_cents == 10_000
      assert tx.idempotency_key == "pi:pi_abc"
    end

    test "auto-recharge intent stamps kind=auto_recharged + source=stripe_off_session",
         %{conn: conn} do
      org = org_fixture()

      event = %{
        "id" => "evt_pi_auto",
        "type" => "payment_intent.succeeded",
        "data" => %{
          "object" => %{
            "id" => "pi_auto",
            "amount_received" => 10_000,
            "customer" => "cus_xyz",
            "metadata" => %{
              "kind" => "credit_pack",
              "org_id" => Integer.to_string(org.id),
              "source" => "auto_recharge"
            }
          }
        }
      }

      _ = post_event(conn, event)

      tx = Repo.one(CreditTransaction)
      assert tx.kind == "auto_recharged"
      assert tx.source == "stripe_off_session"
    end

    test "non-credit_pack intent is ignored (no balance change)", %{conn: conn} do
      org = org_fixture()

      event = %{
        "id" => "evt_pi_other",
        "type" => "payment_intent.succeeded",
        "data" => %{
          "object" => %{
            "id" => "pi_other",
            "amount_received" => 5000,
            "customer" => "cus_xyz",
            "metadata" => %{}
          }
        }
      }

      _ = post_event(conn, event)

      reloaded = Repo.get(GBrain.Orgs.Org, org.id)
      assert reloaded.customer_credits_cents == 0
      assert Repo.aggregate(CreditTransaction, :count) == 0
    end
  end

  describe "charge.dispute.created" do
    test "freezes credit operations on the disputing org", %{conn: conn} do
      org = org_fixture()

      event = %{
        "id" => "evt_dispute_1",
        "type" => "charge.dispute.created",
        "data" => %{
          "object" => %{
            "id" => "dp_abc",
            "charge" => "ch_xyz",
            "metadata" => %{"org_id" => Integer.to_string(org.id)}
          }
        }
      }

      _ = post_event(conn, event)

      reloaded = Repo.get(GBrain.Orgs.Org, org.id)
      assert reloaded.credit_frozen == true
      assert reloaded.credit_frozen_reason =~ "stripe_dispute:dp_abc"
    end

    test "reverses a credit-pack deposit when the disputed charge matches", %{conn: conn} do
      org = org_fixture()

      # Deposit first via the same webhook path so stripe_charge_id is
      # stamped exactly the way production stamps it.
      deposit_event = %{
        "id" => "evt_pi_for_dispute",
        "type" => "payment_intent.succeeded",
        "data" => %{
          "object" => %{
            "id" => "pi_dispute_src",
            "amount_received" => 10_000,
            "customer" => "cus_dis",
            "latest_charge" => "ch_dispute_src",
            "metadata" => %{
              "kind" => "credit_pack",
              "org_id" => Integer.to_string(org.id),
              "source" => "checkout"
            }
          }
        }
      }

      _ = post_event(conn, deposit_event)
      assert Repo.get(GBrain.Orgs.Org, org.id).customer_credits_cents == 10_000

      dispute_event = %{
        "id" => "evt_dispute_reverse",
        "type" => "charge.dispute.created",
        "data" => %{
          "object" => %{
            "id" => "dp_reverse",
            "charge" => "ch_dispute_src",
            "metadata" => %{"org_id" => Integer.to_string(org.id)}
          }
        }
      }

      _ = post_event(build_conn(), dispute_event)

      # Balance debited back to zero; refund row written.
      assert Repo.get(GBrain.Orgs.Org, org.id).customer_credits_cents == 0

      refund = Repo.get_by(CreditTransaction, idempotency_key: "dispute:dp_reverse")
      assert refund.kind == "refunded"
      assert refund.amount_cents == -10_000
      assert refund.source == "stripe_refund"
      assert refund.stripe_charge_id == "ch_dispute_src"
    end

    test "dispute without matching deposit (subscription charge) freezes but doesn't refund",
         %{conn: conn} do
      org = org_fixture()

      event = %{
        "id" => "evt_dispute_no_match",
        "type" => "charge.dispute.created",
        "data" => %{
          "object" => %{
            "id" => "dp_no_match",
            "charge" => "ch_sub_invoice",
            "metadata" => %{"org_id" => Integer.to_string(org.id)}
          }
        }
      }

      _ = post_event(conn, event)

      # Org frozen, but no refund row written and balance unchanged.
      reloaded = Repo.get(GBrain.Orgs.Org, org.id)
      assert reloaded.credit_frozen == true
      assert reloaded.customer_credits_cents == 0
      assert Repo.aggregate(CreditTransaction, :count) == 0
    end

    test "re-delivered dispute event is idempotent (no double-reversal)", %{conn: conn} do
      org = org_fixture()

      _ =
        post_event(conn, %{
          "id" => "evt_pi_idem",
          "type" => "payment_intent.succeeded",
          "data" => %{
            "object" => %{
              "id" => "pi_idem",
              "amount_received" => 5_000,
              "latest_charge" => "ch_idem",
              "metadata" => %{
                "kind" => "credit_pack",
                "org_id" => Integer.to_string(org.id),
                "source" => "checkout"
              }
            }
          }
        })

      dispute = fn event_id ->
        %{
          "id" => event_id,
          "type" => "charge.dispute.created",
          "data" => %{
            "object" => %{
              "id" => "dp_idem",
              "charge" => "ch_idem",
              "metadata" => %{"org_id" => Integer.to_string(org.id)}
            }
          }
        }
      end

      _ = post_event(build_conn(), dispute.("evt_dispute_idem_a"))
      _ = post_event(build_conn(), dispute.("evt_dispute_idem_b"))

      assert Repo.get(GBrain.Orgs.Org, org.id).customer_credits_cents == 0
      # Original deposit + exactly one refund row.
      assert Repo.aggregate(CreditTransaction, :count) == 2
    end
  end

  describe "checkout.session.completed" do
    # Safety net for subscription-mode checkouts where the customer closes
    # the tab before the success-URL redirect lands. Webhook provisions
    # the brain so they're not "paid but no brain".

    defp checkout_session_event(opts) do
      session_id = Keyword.get(opts, :session_id, "cs_test_#{System.unique_integer([:positive])}")

      event_id =
        Keyword.get(opts, :event_id, "evt_cs_#{System.unique_integer([:positive])}")

      %{
        "id" => event_id,
        "type" => "checkout.session.completed",
        "data" => %{
          "object" => %{
            "id" => session_id,
            "mode" => Keyword.get(opts, :mode, "subscription"),
            "subscription" => Keyword.get(opts, :subscription, "sub_cs_x"),
            "customer" => Keyword.get(opts, :customer, "cus_cs_x"),
            "client_reference_id" => Keyword.get(opts, :client_reference_id)
          }
        }
      }
    end

    test "subscription-mode session with no harness yet → creates harness + entitlement",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      plan = GBrain.Plans.default()

      event =
        checkout_session_event(
          subscription: "sub_cs_new_1",
          customer: "cus_cs_new_1",
          client_reference_id: "#{user.id}:#{org.id}:#{plan.id}"
        )

      conn = post_event(conn, event)
      assert conn.status == 200

      harness = Harnesses.get_brain_by_subscription("sub_cs_new_1")
      assert harness
      assert harness.org_id == org.id
      assert harness.name =~ "agent"

      entitlement = Repo.get_by(Entitlement, harness_id: harness.id)
      assert entitlement.stripe_subscription_id == "sub_cs_new_1"
      assert entitlement.plan_id == plan.id
    end

    test "is idempotent — second delivery doesn't double-provision", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      plan = GBrain.Plans.default()
      client_ref = "#{user.id}:#{org.id}:#{plan.id}"

      _ =
        post_event(
          conn,
          checkout_session_event(
            event_id: "evt_cs_idem_a",
            subscription: "sub_cs_idem",
            client_reference_id: client_ref
          )
        )

      # Stripe re-fires with a different event_id (or the success-URL
      # finalized first) — either way, we should not create a second
      # harness for the same subscription.
      _ =
        post_event(
          build_conn(),
          checkout_session_event(
            event_id: "evt_cs_idem_b",
            subscription: "sub_cs_idem",
            client_reference_id: client_ref
          )
        )

      assert Repo.aggregate(Harnesses.Harness, :count) == 1
      assert Repo.aggregate(Entitlement, :count) == 1
    end

    test "payment-mode session (credit pack) is ignored — no harness created",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      event =
        checkout_session_event(
          mode: "payment",
          subscription: nil,
          client_reference_id: "#{user.id}:#{org.id}:explorer"
        )

      conn = post_event(conn, event)
      assert conn.status == 200
      assert Repo.aggregate(Harnesses.Harness, :count) == 0
    end

    test "unparseable client_reference_id → ack 200, no harness created",
         %{conn: conn} do
      event =
        checkout_session_event(
          subscription: "sub_cs_bad_ref",
          client_reference_id: "not:a:valid:reference"
        )

      conn = post_event(conn, event)
      assert conn.status == 200
      assert Repo.aggregate(Harnesses.Harness, :count) == 0
    end
  end

  describe "unknown events" do
    test "ack 200 — Stripe expects success to stop retrying", %{conn: conn} do
      event = %{
        "id" => "evt_unknown_1",
        "type" => "some.future.event.we.dont.handle",
        "data" => %{"object" => %{}}
      }

      conn = post_event(conn, event)
      assert conn.status == 200
    end
  end

  describe "bad input" do
    # Malformed JSON is rejected by Plug.Parsers upstream of the
    # controller — we don't need to assert that behavior, just rely
    # on Phoenix's default 400 ParseError handling.

    test "missing event id or type → 400", %{conn: conn} do
      conn = post_event(conn, %{"foo" => "bar"})
      assert conn.status == 400
    end
  end

  describe "signature verification" do
    setup do
      # Enable signing for this describe block only
      Application.put_env(:gbrain, :stripe,
        webhook_signing_required: true,
        webhook_secret: "whsec_test_secret"
      )

      on_exit(fn ->
        Application.put_env(:gbrain, :stripe,
          webhook_signing_required: false,
          webhook_secret: "whsec_test_only"
        )
      end)

      :ok
    end

    test "missing Stripe-Signature header → 400 invalid_signature", %{conn: conn} do
      conn = post_event(conn, invoice_event("invoice.upcoming", "sub_x"))
      assert conn.status == 400
      assert Jason.decode!(conn.resp_body)["error"] == "invalid_signature"
    end

    test "valid signature → 200", %{conn: conn} do
      raw_body = Jason.encode!(invoice_event("invoice.upcoming", "sub_sig_ok"))
      _ = setup_brain_with_sub("sub_sig_ok")

      timestamp = System.system_time(:second)
      payload = "#{timestamp}.#{raw_body}"

      sig =
        :crypto.mac(:hmac, :sha256, "whsec_test_secret", payload) |> Base.encode16(case: :lower)

      header = "t=#{timestamp},v1=#{sig}"

      conn =
        conn
        |> put_req_header("stripe-signature", header)
        |> put_req_header("content-type", "application/json")
        |> post(~p"/billing/webhooks/stripe", raw_body)

      assert conn.status == 200
    end
  end

  describe "invoice.payment_failed" do
    test "acks 200 + logs a warning (richer dunning is a later phase)", %{conn: conn} do
      event = %{
        "id" => "evt_fail_1",
        "type" => "invoice.payment_failed",
        "data" => %{
          "object" => %{
            "id" => "in_test_fail",
            "subscription" => "sub_failing"
          }
        }
      }

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn = post_event(conn, event)
          assert conn.status == 200
        end)

      assert log =~ "invoice.payment_failed"
      assert log =~ "sub_failing"
    end

    test "tolerates missing subscription field — logs <unknown>", %{conn: conn} do
      event = %{
        "id" => "evt_fail_no_sub",
        "type" => "invoice.payment_failed",
        "data" => %{"object" => %{"id" => "in_no_sub"}}
      }

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn = post_event(conn, event)
          assert conn.status == 200
        end)

      assert log =~ "<unknown>"
    end
  end

  describe "customer.subscription.deleted" do
    test "acks 200 (event handled, current period stays valid)", %{conn: conn} do
      event = %{
        "id" => "evt_sub_del",
        "type" => "customer.subscription.deleted",
        "data" => %{"object" => %{"id" => "sub_xyz", "status" => "canceled"}}
      }

      conn = post_event(conn, event)
      assert conn.status == 200

      # Event was acked + dispatched (a duplicate replay returns
      # `:duplicate` to prove we processed it the first time).
      assert Repo.aggregate(StripeWebhookEvent, :count) == 1
      stored = Repo.one(StripeWebhookEvent)
      assert stored.event_type == "customer.subscription.deleted"
    end

    test "clears stripe_subscription_id on the matching entitlement so MRR drops",
         %{conn: conn} do
      # MRR is defined as "entitlements with stripe_subscription_id set"
      # (see Harnesses.current_mrr_cents/0). When Stripe tells us the sub
      # is gone, the column needs to null so the row stops contributing.
      org = GBrain.TestHelpers.org_fixture()
      harness = GBrain.TestHelpers.harness_fixture(org)
      {:ok, ent} = GBrain.Harnesses.record_entitlement(harness, "sub_cancel_me", "explorer")
      assert ent.stripe_subscription_id == "sub_cancel_me"
      mrr_before = GBrain.Harnesses.current_mrr_cents()
      assert mrr_before > 0

      event = %{
        "id" => "evt_sub_del_clears",
        "type" => "customer.subscription.deleted",
        "data" => %{"object" => %{"id" => "sub_cancel_me", "status" => "canceled"}}
      }

      conn = post_event(conn, event)
      assert conn.status == 200

      reloaded = Repo.get!(GBrain.Harnesses.Entitlement, ent.id)
      assert is_nil(reloaded.stripe_subscription_id)
      # plan_id stays — the entitlement still describes what the brain
      # is shaped as; only the revenue-counting clock stops.
      assert reloaded.plan_id == "explorer"

      assert GBrain.Harnesses.current_mrr_cents() == mrr_before - 20_000
    end
  end

  describe "payment_intent.payment_failed" do
    test "acks 200 + logs that the top-up didn't deposit", %{conn: conn} do
      event = %{
        "id" => "evt_pi_failed",
        "type" => "payment_intent.payment_failed",
        "data" => %{
          "object" => %{
            "id" => "pi_failed",
            "customer" => "cus_xyz"
          }
        }
      }

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn = post_event(conn, event)
          assert conn.status == 200
        end)

      assert log =~ "payment_intent.payment_failed"
      assert log =~ "pi_failed"
      assert log =~ "did not deposit"
    end
  end

  describe "invoice.upcoming / paid — period extraction edge cases" do
    # The Stripe dahlia API moved period info from top-level
    # `period_start`/`period_end` onto `lines.data[0].period`. The
    # controller accepts both shapes; pin both so the next provider
    # shape shift gets caught here, not by a customer report.

    test "dahlia shape: period read from lines.data[0].period", %{conn: conn} do
      %{entitlement: ent} = setup_brain_with_sub("sub_dahlia")

      # period_start/period_end at the top level are equal — Stripe's
      # degenerate shape — so we must read the line item's period.
      event = %{
        "id" => "evt_dahlia",
        "type" => "invoice.paid",
        "data" => %{
          "object" => %{
            "id" => "in_dahlia",
            "parent" => %{"subscription_details" => %{"subscription" => "sub_dahlia"}},
            "period_start" => 1_700_000_000,
            "period_end" => 1_700_000_000,
            "lines" => %{
              "data" => [
                %{
                  "period" => %{
                    "start" => 1_700_000_000,
                    "end" => 1_700_000_000 + 30 * 24 * 60 * 60
                  }
                }
              ]
            }
          }
        }
      }

      conn = post_event(conn, event)
      assert conn.status == 200

      period = Repo.one(AllowancePeriod)
      assert period.entitlement_id == ent.id
      # 30-day window from the line item.
      assert DateTime.diff(period.period_end_at, period.period_start_at, :second) == 30 * 86_400
    end

    test "pre-dahlia shape: still works via top-level period_start/period_end", %{conn: conn} do
      %{entitlement: ent} = setup_brain_with_sub("sub_legacy_shape")

      event =
        invoice_event("invoice.paid", "sub_legacy_shape",
          period_start: 1_700_000_000,
          period_end: 1_700_000_000 + 30 * 24 * 60 * 60
        )

      conn = post_event(conn, event)
      assert conn.status == 200

      period = Repo.one(AllowancePeriod)
      assert period.entitlement_id == ent.id
    end

    test "degenerate top-level period + missing lines → ignored", %{conn: conn} do
      _ = setup_brain_with_sub("sub_degenerate")

      event = %{
        "id" => "evt_degen",
        "type" => "invoice.paid",
        "data" => %{
          "object" => %{
            "id" => "in_degen",
            "subscription" => "sub_degenerate",
            # period_start == period_end → zero-length window. We
            # reject this and don't mint a period.
            "period_start" => 1_700_000_000,
            "period_end" => 1_700_000_000
          }
        }
      }

      conn = post_event(conn, event)
      assert conn.status == 200
      assert Repo.aggregate(AllowancePeriod, :count) == 0
    end

    test "missing subscription id → ignored (no entitlement to match)", %{conn: conn} do
      event = %{
        "id" => "evt_no_sub",
        "type" => "invoice.paid",
        "data" => %{
          "object" => %{
            "id" => "in_no_sub",
            "period_start" => 1_700_000_000,
            "period_end" => 1_700_000_000 + 30 * 24 * 60 * 60
          }
        }
      }

      conn = post_event(conn, event)
      assert conn.status == 200
      assert Repo.aggregate(AllowancePeriod, :count) == 0
    end
  end
end
