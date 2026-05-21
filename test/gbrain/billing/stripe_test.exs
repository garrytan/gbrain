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

    test "create_price failure after product creation bubbles up" do
      # GET /prices → empty. POST /products → 200. POST /prices → 400.
      # Exercises the {:error, _} arm of create_price/2 specifically — a
      # different code path from "lookup_key search returned 4xx."
      step = :ets.new(:step, [:public, :set])
      :ets.insert(step, {:n, 0})

      stub_stripe(fn conn ->
        [{:n, n}] = :ets.lookup(step, :n)
        :ets.insert(step, {:n, n + 1})

        case {n, conn.method, conn.request_path} do
          {0, "GET", "/v1/prices"} ->
            send_json(conn, 200, %{"data" => []})

          {1, "POST", "/v1/products"} ->
            send_json(conn, 200, %{"id" => "prod_x"})

          {2, "POST", "/v1/prices"} ->
            send_json(conn, 402, %{
              "error" => %{"type" => "card_error", "message" => "Price rejected"}
            })

          other ->
            flunk("unexpected stripe call: #{inspect(other)}")
        end
      end)

      plan = %{
        stripe: %{lookup_key: "plan_x_30000", price_cents: 30_000},
        name: "X",
        description: "X",
        id: "x"
      }

      assert {:error, "Stripe 402: Price rejected"} = Stripe.ensure_price(plan)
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

    test "Stripe 4xx on POST /checkout/sessions bubbles up as {:error, _}" do
      stub_stripe(fn conn ->
        assert conn.request_path == "/v1/checkout/sessions"

        send_json(conn, 400, %{
          "error" => %{"type" => "invalid_request_error", "message" => "Invalid price"}
        })
      end)

      assert {:error, "Stripe 400: Invalid price"} =
               Stripe.create_checkout_session("price_bogus",
                 success_url: "https://example.com/success",
                 cancel_url: "https://example.com/cancel"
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

    test "creates product + one-time price when the credit_pack lookup_key has no match" do
      # First-purchase bootstrap: no Stripe Price exists yet, so
      # ensure_credit_pack_price does GET /prices → POST /products → POST /prices,
      # then the checkout session is created against the new price.
      step = :ets.new(:step, [:public, :set])
      :ets.insert(step, {:n, 0})

      stub_stripe(fn conn ->
        [{:n, n}] = :ets.lookup(step, :n)
        :ets.insert(step, {:n, n + 1})

        case {n, conn.method, conn.request_path} do
          {0, "GET", "/v1/prices"} ->
            send_json(conn, 200, %{"data" => []})

          {1, "POST", "/v1/products"} ->
            {:ok, body, _} = Plug.Conn.read_body(conn)
            params = URI.decode_query(body)
            assert params["name"] == "gbrain credits"
            assert params["metadata[kind]"] == "credit_pack"
            send_json(conn, 200, %{"id" => "prod_cp_new"})

          {2, "POST", "/v1/prices"} ->
            {:ok, body, _} = Plug.Conn.read_body(conn)
            params = URI.decode_query(body)
            assert params["product"] == "prod_cp_new"
            assert params["unit_amount"] == "10000"
            assert params["currency"] == "usd"
            assert params["lookup_key"] == "credit_pack_10000"
            # NB: credit-pack price has no recurring[interval] — it's one-time.
            refute Map.has_key?(params, "recurring[interval]")
            send_json(conn, 200, %{"id" => "price_cp_new"})

          {3, "POST", "/v1/checkout/sessions"} ->
            {:ok, body, _} = Plug.Conn.read_body(conn)
            params = URI.decode_query(body)
            assert params["line_items[0][price]"] == "price_cp_new"
            send_json(conn, 200, %{"id" => "cs_cp_new", "url" => "https://stripe/cs_cp_new"})

          other ->
            flunk("unexpected stripe call: #{inspect(other)}")
        end
      end)

      assert {:ok, %{session_id: "cs_cp_new"}} =
               Stripe.create_credit_pack_checkout_session(7,
                 success_url: "https://example.com/s",
                 cancel_url: "https://example.com/c"
               )
    end

    test "credit-pack price creation failure bubbles up — no checkout session attempted" do
      # If Stripe rejects POST /prices after the product was created,
      # ensure_credit_pack_price returns {:error, _}; create_credit_pack_checkout_session
      # must short-circuit and never call /checkout/sessions.
      step = :ets.new(:step, [:public, :set])
      :ets.insert(step, {:n, 0})

      stub_stripe(fn conn ->
        [{:n, n}] = :ets.lookup(step, :n)
        :ets.insert(step, {:n, n + 1})

        case {n, conn.method, conn.request_path} do
          {0, "GET", "/v1/prices"} ->
            send_json(conn, 200, %{"data" => []})

          {1, "POST", "/v1/products"} ->
            send_json(conn, 200, %{"id" => "prod_cp_x"})

          {2, "POST", "/v1/prices"} ->
            send_json(conn, 400, %{
              "error" => %{"type" => "invalid_request_error", "message" => "Bad price"}
            })

          {3, _, _} ->
            flunk("checkout session should not be attempted after price failure")

          other ->
            flunk("unexpected stripe call: #{inspect(other)}")
        end
      end)

      assert {:error, "Stripe 400: Bad price"} =
               Stripe.create_credit_pack_checkout_session(7,
                 success_url: "https://example.com/s",
                 cancel_url: "https://example.com/c"
               )
    end

    test "lookup_key search 5xx (not :not_found) bubbles up without creating a product" do
      # The find-or-create path branches on {:error, :not_found}; any other
      # error from /prices must propagate untouched so we don't create a
      # duplicate Stripe Product on a transient 500.
      prior = Application.get_env(:gbrain, :stripe_req_opts, [])
      Application.put_env(:gbrain, :stripe_req_opts, Keyword.put(prior, :retry, false))
      on_exit(fn -> Application.put_env(:gbrain, :stripe_req_opts, prior) end)

      stub_stripe(fn conn ->
        case conn.request_path do
          "/v1/prices" ->
            send_json(conn, 500, %{"error" => %{"message" => "Stripe unavailable"}})

          "/v1/products" ->
            flunk("must not create a product when /prices itself errored")
        end
      end)

      assert {:error, "Stripe 500: Stripe unavailable"} =
               Stripe.create_credit_pack_checkout_session(7,
                 success_url: "https://example.com/s",
                 cancel_url: "https://example.com/c"
               )
    end

    test "checkout session POST failure after price resolution bubbles up" do
      # ensure_credit_pack_price succeeds (existing price), then POST
      # /checkout/sessions fails. Exercises the trailing {:error, _} arm.
      step = :ets.new(:step, [:public, :set])
      :ets.insert(step, {:n, 0})

      stub_stripe(fn conn ->
        [{:n, n}] = :ets.lookup(step, :n)
        :ets.insert(step, {:n, n + 1})

        case {n, conn.request_path} do
          {0, "/v1/prices"} ->
            send_json(conn, 200, %{"data" => [%{"id" => "price_cp"}]})

          {1, "/v1/checkout/sessions"} ->
            send_json(conn, 400, %{
              "error" => %{"type" => "invalid_request_error", "message" => "Bad metadata"}
            })

          other ->
            flunk("unexpected stripe call: #{inspect(other)}")
        end
      end)

      assert {:error, "Stripe 400: Bad metadata"} =
               Stripe.create_credit_pack_checkout_session(7,
                 success_url: "https://example.com/s",
                 cancel_url: "https://example.com/c"
               )
    end

    test "customer_email is forwarded to the credit-pack session when supplied" do
      stub_stripe(fn conn ->
        case conn.request_path do
          "/v1/prices" ->
            send_json(conn, 200, %{"data" => [%{"id" => "price_cp"}]})

          "/v1/checkout/sessions" ->
            {:ok, body, _} = Plug.Conn.read_body(conn)
            params = URI.decode_query(body)
            assert params["customer_email"] == "buyer@example.com"
            send_json(conn, 200, %{"id" => "cs_cp", "url" => "https://stripe/cs_cp"})
        end
      end)

      assert {:ok, %{session_id: "cs_cp"}} =
               Stripe.create_credit_pack_checkout_session(7,
                 success_url: "https://example.com/s",
                 cancel_url: "https://example.com/c",
                 customer_email: "buyer@example.com"
               )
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

    test "non-404 errors surface as {:error, _} — do NOT get swallowed as already-canceled" do
      # Hard-won lesson: only 404 means "already gone." A 500 or 402 is a real
      # failure the caller needs to see; collapsing it to :already_canceled
      # would silently leave the subscription billing the customer.
      stub_stripe(fn conn ->
        send_json(conn, 500, %{"error" => %{"message" => "Stripe is down"}})
      end)

      assert {:error, "Stripe 500: Stripe is down"} = Stripe.cancel_subscription("sub_xyz")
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

    test "Stripe 4xx error bubbles up — no portal URL returned" do
      stub_stripe(fn conn ->
        send_json(conn, 400, %{
          "error" => %{"type" => "invalid_request_error", "message" => "No such customer"}
        })
      end)

      assert {:error, "Stripe 400: No such customer"} =
               Stripe.create_billing_portal_session("cus_missing",
                 return_url: "https://example.com/workspace"
               )
    end
  end

  # ── HTTP helper edge cases ──────────────────────────────────────
  #
  # The wrapper has to handle three response shapes:
  #   1. 2xx → {:ok, body}
  #   2. non-2xx with Stripe's `{"error": {...}}` envelope → {:error, "Stripe N: msg"}
  #   3. non-2xx WITHOUT that envelope (HTML/upstream proxy/CDN page) → {:error, "Stripe N: <inspect>"}
  # Plus a transport-level failure (connect timeout / DNS failure / TLS) where Req
  # returns `{:error, %Mint.TransportError{}}` from the call site.

  describe "handle_response/1 — fallbacks" do
    setup do
      # Req auto-retries 5xx by default — disable so the fallback tests stay
      # fast (no 1s + 2s + 4s exponential backoff per assertion).
      prior = Application.get_env(:gbrain, :stripe_req_opts, [])

      Application.put_env(
        :gbrain,
        :stripe_req_opts,
        Keyword.put(prior, :retry, false)
      )

      on_exit(fn -> Application.put_env(:gbrain, :stripe_req_opts, prior) end)
      :ok
    end

    test "5xx HTML page (no JSON error envelope) returns a stringified {:error, _}" do
      # Stripe's CDN edge sometimes returns HTML on a 502 before the API
      # process even sees the request. The wrapper falls back to inspect/1
      # rather than crashing on the missing "error" key.
      stub_stripe(fn conn ->
        conn
        |> Plug.Conn.put_resp_header("content-type", "text/html")
        |> Plug.Conn.resp(502, "<html><body>Bad Gateway</body></html>")
      end)

      assert {:error, "Stripe 502:" <> rest} =
               Stripe.retrieve_checkout_session("cs_anything")

      assert rest =~ "Bad Gateway"
    end

    test "non-Stripe JSON shape (no `error` key) still surfaces as {:error, _}" do
      # Defensive: a proxy or gateway returning JSON without Stripe's envelope.
      stub_stripe(fn conn ->
        send_json(conn, 503, %{"reason" => "maintenance"})
      end)

      assert {:error, "Stripe 503:" <> _} =
               Stripe.retrieve_checkout_session("cs_x")
    end

    test "Stripe error body with no message falls back to inspect/1 on the error map" do
      # The wrapper formats as `"Stripe #{status}: #{error["message"] || inspect(error)}"`.
      # If `message` is missing, inspect should still render something sensible.
      stub_stripe(fn conn ->
        send_json(conn, 422, %{"error" => %{"type" => "api_error", "code" => "unknown"}})
      end)

      assert {:error, "Stripe 422:" <> rest} =
               Stripe.retrieve_checkout_session("cs_x")

      assert rest =~ "api_error"
    end

    test "transport-level failure (timeout) surfaces the raw reason" do
      # Simulate a Mint.TransportError so Req returns {:error, reason}
      # at the call site. handle_response/1 must forward it through as
      # {:error, reason} — without crashing on a missing %{status, body} shape.
      stub_stripe(fn conn ->
        Req.Test.transport_error(conn, :timeout)
      end)

      assert {:error, %Req.TransportError{reason: :timeout}} =
               Stripe.retrieve_checkout_session("cs_x")
    end
  end

  # ── Config gate ─────────────────────────────────────────────────

  describe "secret_key configuration" do
    test "missing :secret_key raises a clear error on the first API call" do
      # Wipe the secret so headers/0 hits the raise branch.
      prior = Application.get_env(:gbrain, :stripe, [])
      Application.put_env(:gbrain, :stripe, Keyword.delete(prior, :secret_key))

      on_exit(fn -> Application.put_env(:gbrain, :stripe, prior) end)

      assert_raise RuntimeError, ~r/Missing :gbrain, :stripe, :secret_key config/, fn ->
        Stripe.retrieve_checkout_session("cs_x")
      end
    end
  end
end
