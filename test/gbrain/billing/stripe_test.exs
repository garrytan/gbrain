defmodule GBrain.Billing.StripeTest do
  @moduledoc """
  Exercises the Stripe HTTP wrapper through `Req.Test` stubs — per-test
  inline responses, no fake-backend module. Each test sets up only the
  Stripe endpoints it actually hits.

  Why not the GBrain.Billing.StripeStub already in test/support/?
  That stub implements GBrain.Billing.Stripe's high-level functions in
  Elixir code (no HTTP). It's used by webhook + checkout tests that
  don't care about the wrapper itself. This file directly exercises
  the wire-layer: parameter shape, response handling, error
  classification.
  """

  use ExUnit.Case, async: false

  alias GBrain.Billing.Stripe

  setup do
    prior_secret = Application.get_env(:gbrain, :stripe, [])
    Application.put_env(:gbrain, :stripe, Keyword.put(prior_secret, :secret_key, "sk_test_x"))
    Application.put_env(:gbrain, :stripe_req_opts, plug: {Req.Test, __MODULE__})

    on_exit(fn ->
      Application.put_env(:gbrain, :stripe, prior_secret)
      Application.delete_env(:gbrain, :stripe_req_opts)
    end)

    :ok
  end

  defp stub_stripe(handler) do
    Req.Test.stub(__MODULE__, handler)
  end

  defp send_json(conn, status, body) do
    conn
    |> Plug.Conn.put_resp_header("content-type", "application/json")
    |> Plug.Conn.resp(status, Jason.encode!(body))
  end

  # ── Plan price provisioning ─────────────────────────────────────

  describe "ensure_price/1 — find-or-create" do
    test "returns the existing price id when the lookup_key matches" do
      stub_stripe(fn conn ->
        assert conn.method == "GET"
        assert conn.request_path == "/v1/prices"
        send_json(conn, 200, %{"data" => [%{"id" => "price_existing_xyz"}]})
      end)

      plan = %{
        stripe: %{lookup_key: "plan_explorer_30000", price_cents: 30_000},
        name: "Explorer",
        description: "test",
        id: "explorer"
      }

      assert {:ok, "price_existing_xyz"} = Stripe.ensure_price(plan)
    end

    test "creates product + price when lookup_key has no match" do
      # 3-hop dance: GET /prices (empty) → POST /products → POST /prices
      step = :ets.new(:step, [:public, :set])
      :ets.insert(step, {:n, 0})

      stub_stripe(fn conn ->
        [{:n, n}] = :ets.lookup(step, :n)
        :ets.insert(step, {:n, n + 1})

        case {n, conn.method, conn.request_path} do
          {0, "GET", "/v1/prices"} ->
            send_json(conn, 200, %{"data" => []})

          {1, "POST", "/v1/products"} ->
            send_json(conn, 200, %{"id" => "prod_new"})

          {2, "POST", "/v1/prices"} ->
            send_json(conn, 200, %{"id" => "price_new"})

          other ->
            flunk("unexpected stripe call: #{inspect(other)}")
        end
      end)

      plan = %{
        stripe: %{lookup_key: "plan_explorer_30000", price_cents: 30_000},
        name: "Explorer",
        description: "Solo plan",
        id: "explorer"
      }

      assert {:ok, "price_new"} = Stripe.ensure_price(plan)
    end

    test "surfaces the 4xx body verbatim from Stripe" do
      stub_stripe(fn conn ->
        send_json(conn, 400, %{
          "error" => %{
            "type" => "invalid_request_error",
            "message" => "Bad request"
          }
        })
      end)

      plan = %{stripe: %{lookup_key: "bogus"}, name: "x", description: "x", id: "x"}
      assert {:error, _} = Stripe.ensure_price(plan)
    end
  end

  # ── Checkout sessions ───────────────────────────────────────────

  describe "create_checkout_session/2 — subscription mode" do
    test "POSTs subscription mode with the required url params" do
      stub_stripe(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/checkout/sessions"

        # form-encoded body
        {:ok, body, _} = Plug.Conn.read_body(conn)
        params = URI.decode_query(body)

        assert params["mode"] == "subscription"
        assert params["line_items[0][price]"] == "price_xyz"
        assert params["line_items[0][quantity]"] == "1"
        assert params["success_url"] == "https://example.com/success"
        assert params["cancel_url"] == "https://example.com/cancel"

        send_json(conn, 200, %{
          "id" => "cs_test_abc",
          "url" => "https://checkout.stripe.com/cs_test_abc"
        })
      end)

      assert {:ok, %{session_id: "cs_test_abc", url: "https://checkout.stripe.com/cs_test_abc"}} =
               Stripe.create_checkout_session("price_xyz",
                 success_url: "https://example.com/success",
                 cancel_url: "https://example.com/cancel"
               )
    end

    test "client_reference_id + customer_email when supplied get sent through" do
      stub_stripe(fn conn ->
        {:ok, body, _} = Plug.Conn.read_body(conn)
        params = URI.decode_query(body)

        assert params["client_reference_id"] == "user_id:42"
        assert params["customer_email"] == "alice@example.com"

        send_json(conn, 200, %{"id" => "cs_test_y", "url" => "https://stripe/y"})
      end)

      Stripe.create_checkout_session("price_xyz",
        success_url: "https://example.com/success",
        cancel_url: "https://example.com/cancel",
        client_reference_id: "user_id:42",
        customer_email: "alice@example.com"
      )
    end

    test "nil optional params don't appear in the form body" do
      stub_stripe(fn conn ->
        {:ok, body, _} = Plug.Conn.read_body(conn)
        params = URI.decode_query(body)

        refute Map.has_key?(params, "client_reference_id")
        refute Map.has_key?(params, "customer_email")

        send_json(conn, 200, %{"id" => "cs", "url" => "https://x"})
      end)

      Stripe.create_checkout_session("price_xyz",
        success_url: "https://example.com/success",
        cancel_url: "https://example.com/cancel"
      )
    end
  end

  describe "retrieve_checkout_session/1" do
    test "GETs the session by id and returns the body" do
      stub_stripe(fn conn ->
        assert conn.method == "GET"
        assert conn.request_path == "/v1/checkout/sessions/cs_test_abc"

        send_json(conn, 200, %{
          "id" => "cs_test_abc",
          "payment_status" => "paid",
          "customer" => "cus_xyz",
          "subscription" => "sub_xyz",
          "client_reference_id" => "1:2:explorer"
        })
      end)

      assert {:ok, %{"payment_status" => "paid", "subscription" => "sub_xyz"}} =
               Stripe.retrieve_checkout_session("cs_test_abc")
    end

    test "passes 4xx errors through as {:error, _}" do
      stub_stripe(fn conn ->
        send_json(conn, 404, %{"error" => %{"message" => "No such session"}})
      end)

      assert {:error, _} = Stripe.retrieve_checkout_session("cs_does_not_exist")
    end
  end

  # ── Credit-pack flow ────────────────────────────────────────────

  describe "create_credit_pack_checkout_session/2" do
    test "stamps kind=credit_pack + org_id metadata on session and payment_intent" do
      step = :ets.new(:step, [:public, :set])
      :ets.insert(step, {:n, 0})

      stub_stripe(fn conn ->
        [{:n, n}] = :ets.lookup(step, :n)
        :ets.insert(step, {:n, n + 1})

        case {n, conn.method, conn.request_path} do
          # ensure_credit_pack_price hits /prices first
          {0, "GET", "/v1/prices"} ->
            send_json(conn, 200, %{"data" => [%{"id" => "price_cp"}]})

          {1, "POST", "/v1/checkout/sessions"} ->
            {:ok, body, _} = Plug.Conn.read_body(conn)
            params = URI.decode_query(body)

            assert params["mode"] == "payment"
            assert params["metadata[kind]"] == "credit_pack"
            assert params["metadata[org_id]"] == "42"
            assert params["metadata[source]"] == "checkout"
            # Echoes onto the payment_intent so the webhook can read.
            assert params["payment_intent_data[metadata][kind]"] == "credit_pack"
            assert params["payment_intent_data[metadata][org_id]"] == "42"

            send_json(conn, 200, %{"id" => "cs_cp", "url" => "https://stripe/cs_cp"})

          other ->
            flunk("unexpected stripe call: #{inspect(other)}")
        end
      end)

      assert {:ok, %{session_id: "cs_cp"}} =
               Stripe.create_credit_pack_checkout_session(42,
                 success_url: "https://example.com/s",
                 cancel_url: "https://example.com/c"
               )
    end

    test "credit_pack_amount_cents is the canonical dollar amount" do
      assert Stripe.credit_pack_amount_cents() == 10_000
    end
  end

  describe "create_off_session_credit_pack_intent/3" do
    test "POSTs with off_session + confirm + idempotency-key header" do
      stub_stripe(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/payment_intents"

        assert {"idempotency-key", "topup_org_42_2026-05-20"} in conn.req_headers

        {:ok, body, _} = Plug.Conn.read_body(conn)
        params = URI.decode_query(body)

        assert params["off_session"] == "true"
        assert params["confirm"] == "true"
        assert params["customer"] == "cus_test"
        assert params["metadata[kind]"] == "credit_pack"
        assert params["metadata[org_id]"] == "42"
        assert params["metadata[source]"] == "auto_recharge"

        send_json(conn, 200, %{"id" => "pi_test", "status" => "succeeded"})
      end)

      assert {:ok, %{"status" => "succeeded"}} =
               Stripe.create_off_session_credit_pack_intent(
                 "cus_test",
                 42,
                 "topup_org_42_2026-05-20"
               )
    end

    test "surfaces requires_action (3DS) as a regular {:ok, _}" do
      stub_stripe(fn conn ->
        send_json(conn, 200, %{"id" => "pi_test", "status" => "requires_action"})
      end)

      assert {:ok, %{"status" => "requires_action"}} =
               Stripe.create_off_session_credit_pack_intent(
                 "cus_test",
                 42,
                 "topup_x"
               )
    end
  end

  # ── Subscription cancellation ───────────────────────────────────

  describe "cancel_subscription/1" do
    test "DELETE /subscriptions/:id → {:ok, sub}" do
      stub_stripe(fn conn ->
        assert conn.method == "DELETE"
        assert conn.request_path == "/v1/subscriptions/sub_xyz"

        send_json(conn, 200, %{"id" => "sub_xyz", "status" => "canceled"})
      end)

      assert {:ok, %{"status" => "canceled"}} = Stripe.cancel_subscription("sub_xyz")
    end

    test "404 collapses to {:ok, :already_canceled} so the caller can retry idempotently" do
      stub_stripe(fn conn ->
        send_json(conn, 404, %{"error" => %{"message" => "No such subscription"}})
      end)

      assert {:ok, :already_canceled} = Stripe.cancel_subscription("sub_already_gone")
    end
  end

  # ── Billing portal ──────────────────────────────────────────────

  describe "create_billing_portal_session/2" do
    test "POSTs customer + return_url, returns the portal URL" do
      stub_stripe(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/billing_portal/sessions"

        {:ok, body, _} = Plug.Conn.read_body(conn)
        params = URI.decode_query(body)

        assert params["customer"] == "cus_test"
        assert params["return_url"] == "https://example.com/workspace"

        send_json(conn, 200, %{"url" => "https://billing.stripe.com/session/123"})
      end)

      assert {:ok, %{url: "https://billing.stripe.com/session/123"}} =
               Stripe.create_billing_portal_session("cus_test",
                 return_url: "https://example.com/workspace"
               )
    end
  end
end
