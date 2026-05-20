defmodule GBrainWeb.Plugs.InferenceProxy do
  @moduledoc """
  Outbound proxy that lets tenant VMs (brain + harness runtimes) make
  Anthropic / OpenAI calls without ever holding a real provider key.
  The runtime SDK is configured with `*_BASE_URL` pointing at us and
  `*_API_KEY` set to a per-consumer mothership token; we validate the
  token, look up the consumer, swap the auth header for the real
  provider key (held only on the mothership), and forward.

  ## Order of operations

    1. Pull the inference token from `x-api-key` (Anthropic shape) or
       `Authorization: Bearer …` (OpenAI shape).
    2. SHA-256 lookup → `{:memory|:harness, id}` or 401.
    3. `Inference.shutoff?/1` — 429 + a usage row tagged `"shutoff"`
       if an operator has cut this consumer off.
    4. Read raw request body (Plug.Parsers is bypassed on these routes).
    5. Forward to the upstream provider URL with the real key. Response
       body is returned verbatim (no transformation).
    6. Record a usage row with token counts + duration + status.

  ## Body-content redaction

  The plug never logs prompts, completions, or any request/response
  body. Only metadata (consumer, provider, model, status, tokens,
  duration) reaches Logger. Pinned by tests in
  `test/security/inference_proxy_threat_test.exs`.
  """

  import Plug.Conn
  require Logger

  alias GBrain.Credits
  alias GBrain.Inference
  alias GBrain.Inference.{Pricing, Providers}

  # Hard 5-minute timeout per request. Long enough for the slowest
  # Anthropic Messages call; short enough that we don't accumulate
  # half-dead streams.
  @timeout_ms 5 * 60 * 1000

  # Plug.Parsers caps at 8MB by default — anything larger gets
  # rejected before we see it. Match that limit so our error message
  # is honest.
  @max_body_bytes 8 * 1024 * 1024

  # Headers we never forward in either direction. Hop-by-hop list per
  # RFC 7230 §6.1 + Plug-managed transport headers.
  @hop_by_hop ~w(host connection keep-alive transfer-encoding content-length proxy-authorization proxy-authenticate te trailer upgrade)

  # Headers we never echo back to the tenant in the RESPONSE direction.
  # Defense in depth: if upstream ever regresses and echoes the
  # Authorization header it received (Anthropic doesn't today, but
  # provider drift is real), we strip it before it reaches the SDK in
  # the tenant container. Same idea for `x-api-key` (some providers
  # accept it as an alt auth shape) and proxy-auth headers.
  @strip_response_headers ~w(authorization x-api-key proxy-authorization)

  @doc """
  Run the proxy for a specific provider and upstream path. Invoked
  from `GBrainWeb.InferenceController` actions; not a `Plug.init/call`
  plug in its own right (we want the controller to declare which
  provider+path we're targeting).

      run(conn, provider: :anthropic, upstream_path: "/v1/messages",
                  endpoint_label: "messages")
  """
  @spec run(Plug.Conn.t(), keyword()) :: Plug.Conn.t()
  def run(conn, opts) do
    started_at = System.monotonic_time(:millisecond)
    provider = Keyword.fetch!(opts, :provider)
    upstream_path = Keyword.fetch!(opts, :upstream_path)
    endpoint_label = Keyword.fetch!(opts, :endpoint_label)
    cfg = Providers.by_id(provider) || raise "unknown provider: #{provider}"

    idempotency_key = conn |> get_req_header("idempotency-key") |> List.first()

    with {:ok, token} <- extract_token(conn),
         {:ok, consumer} <- find_consumer(token),
         attachment = resolve_attachment(consumer, provider),
         :ok <- authorize_attachment(consumer, attachment),
         customer_key = customer_key_from(attachment),
         :ok <-
           check_cap(
             consumer,
             customer_key,
             provider,
             endpoint_label,
             idempotency_key,
             started_at
           ),
         :ok <- pre_flight_balance(consumer, customer_key),
         {:ok, body, conn} <- read_body_or_error(conn),
         model <- parse_model(cfg, body) do
      forward_and_record(
        conn,
        consumer,
        customer_key,
        provider,
        cfg,
        upstream_path,
        endpoint_label,
        model,
        body,
        idempotency_key,
        started_at
      )
    else
      :token_missing -> reply_unauthorized(conn, "missing inference token")
      :token_not_found -> reply_unauthorized(conn, "invalid or revoked inference token")
      {:shutoff, _row} -> reply_shutoff(conn)
      {:byok_missing_customer_key, consumer} -> reply_byok_missing_key(conn, consumer)
      {:inference_unattached, consumer} -> reply_inference_unattached(conn, consumer)
      {:insufficient_credit, consumer} -> reply_out_of_credit(conn, consumer)
      {:error, {:body_too_large, _}} -> reply_error(conn, 413, "request body too large")
      {:error, {:body_read, _}} -> reply_error(conn, 400, "could not read request body")
      {:error, reason} -> reply_bad_gateway(conn, reason)
    end
  end

  # The authorization gate: every harness has an explicit attachment
  # row pointing at a real key (customer or platform). Absence of a
  # row = not authorized to spend money on inference. The kind of
  # refusal depends on the plan: BYOK gets the /setup-key wizard copy,
  # everything else gets the generic "unattached" message (defensive —
  # shouldn't happen post-backfill).
  #
  # Per docs/plans/explicit-inference-attachments.md.
  defp authorize_attachment(_consumer, %{} = _attachment), do: :ok

  defp authorize_attachment({:harness, harness_id} = consumer, nil) do
    if byok_plan?(harness_id) do
      {:byok_missing_customer_key, consumer}
    else
      {:inference_unattached, consumer}
    end
  end

  defp authorize_attachment(_consumer, nil), do: :ok

  # Plan lookup kept ONLY to pick the right refusal copy — the
  # attachment row is the actual security boundary; this just decides
  # whether to say "paste your key" or "this brain isn't set up."
  defp byok_plan?(harness_id) do
    case GBrain.Repo.get_by(GBrain.Harnesses.Entitlement, harness_id: harness_id) do
      %GBrain.Harnesses.Entitlement{plan_id: plan_id}
      when is_binary(plan_id) and plan_id != "" ->
        case GBrain.Plans.get(plan_id) do
          %{inference: %{customer_key: true}} -> true
          _ -> false
        end

      _ ->
        false
    end
  end

  # Extract the customer key from an attachment row, or `nil` for
  # platform attachments. Downstream code (`check_cap`,
  # `pre_flight_balance`, `forward_and_record`) treats `nil` as
  # "platform paid"; this keeps that contract while letting the
  # authorization step run off the attachment row.
  defp customer_key_from(%{anthropic_key: %{custodian_org_id: org_id} = key})
       when not is_nil(org_id),
       do: key

  defp customer_key_from(%{openai_key: %{custodian_org_id: org_id} = key})
       when not is_nil(org_id),
       do: key

  defp customer_key_from(_), do: nil

  # BYOK calls skip the pre-flight: customer's own provider bills them
  # direct, so our buckets aren't on the hook for cost. Platform calls
  # check that the brain has at least a minimum balance combined across
  # allowance + customer_credits before we forward upstream (we don't
  # know the actual cost until the response comes back; the pre-flight
  # is the gate that catches "your brain is paused, top up first").
  defp pre_flight_balance(_consumer, customer_key) when not is_nil(customer_key), do: :ok

  defp pre_flight_balance(consumer, _customer_key) do
    case Credits.pre_flight_check(consumer) do
      :ok -> :ok
      :insufficient -> {:insufficient_credit, consumer}
    end
  end

  # Resolve the per-(harness, provider) attachment row with the key
  # preloaded. `nil` means "no attachment" → authorize_attachment/2
  # turns that into a 402.
  defp resolve_attachment({:harness, harness_id}, provider) do
    Inference.Keys.resolve_attachment(harness_id, provider)
  end

  # === Auth + lookup =====================================================

  defp extract_token(conn) do
    cond do
      token = first_header(conn, "x-api-key") -> {:ok, token}
      token = bearer(conn) -> {:ok, token}
      true -> :token_missing
    end
  end

  defp first_header(conn, name) do
    case get_req_header(conn, name) do
      [value | _] ->
        case String.trim(value) do
          "" -> nil
          trimmed -> trimmed
        end

      _ ->
        nil
    end
  end

  # RFC 6750 §2.1 says the "Bearer" scheme is case-insensitive. Some
  # SDKs and proxies normalize header case but not value case; accept
  # whatever capitalization showed up.
  defp bearer(conn) do
    with [value | _] <- get_req_header(conn, "authorization"),
         [scheme, token] <- String.split(value, " ", parts: 2),
         true <- String.downcase(scheme) == "bearer",
         trimmed when trimmed != "" <- String.trim(token) do
      trimmed
    else
      _ -> nil
    end
  end

  defp find_consumer(token) do
    case Inference.find_consumer_by_token(token) do
      nil -> :token_not_found
      consumer -> {:ok, consumer}
    end
  end

  # === Shutoff gate ======================================================

  defp check_cap(consumer, customer_key, provider, endpoint, idempotency_key, started_at) do
    cond do
      # customer-key calls skip the platform shutoff gate. The cap is about
      # *our* spend; with customer-key the customer's provider bills them
      # direct. If their provider rate-limits or cuts them off,
      # that surfaces as an upstream 401/429, not a platform shutoff.
      not is_nil(customer_key) ->
        :ok

      Inference.shutoff?(consumer) ->
        record!(consumer, customer_key, %{
          provider: Atom.to_string(provider),
          model: "unknown",
          endpoint: endpoint,
          duration_ms: elapsed_ms(started_at),
          status: "shutoff",
          idempotency_key: idempotency_key
        })

        {:shutoff, nil}

      true ->
        :ok
    end
  end

  # Centralised record-the-call wrapper. Routes through
  # `Credits.record_inference/3` so every call:
  #
  #   1. Gets a granular row in `inference_usage` (cost stamped at
  #      write time via `Pricing.cost_cents/1`).
  #   2. Bumps the per-day rollup in `inference_daily`.
  #   3. Debits the right bucket (allowance first, then
  #      customer_credits) and stamps `paid_from` accordingly.
  #
  # All three writes are one Ecto.Multi inside `Credits` — atomic.
  #
  # `paid_by_org_id` continues to be stamped from the customer key at
  # write time so BYOK attribution is durable:
  #
  #   * customer-key call (key != nil) → paid_by_org_id = key.custodian_org_id;
  #     `Credits` skips the bucket debit (the customer's provider bills
  #     them direct).
  #   * System call (key == nil) → paid_by_org_id = nil (platform paid);
  #     bucket gets debited.
  #
  # If the multi fails we MUST NOT pretend the call didn't happen —
  # log loudly with the call metadata so an operator can investigate.
  # Doesn't bubble the error to the client because the upstream
  # inference call already succeeded; the bookkeeping is the part
  # that failed.
  defp record!(consumer, customer_key, attrs) do
    enriched = Map.put(attrs, :paid_by_org_id, paid_by(customer_key))
    cost_cents = Pricing.cost_cents(enriched)

    case Credits.record_inference(consumer, enriched, cost_cents) do
      {:ok, row} ->
        row

      {:error, step, reason, _changes} ->
        Logger.error(
          "[inference] failed to record usage row " <>
            "(step=#{step} consumer=#{inspect(consumer)} provider=#{enriched[:provider]} " <>
            "model=#{enriched[:model]} status=#{enriched[:status]} " <>
            "input_tokens=#{enriched[:input_tokens]} output_tokens=#{enriched[:output_tokens]} " <>
            "cost_cents=#{cost_cents} paid_by_org_id=#{enriched[:paid_by_org_id]} " <>
            "reason=#{inspect(reason)})"
        )

        nil
    end
  end

  defp paid_by(nil), do: nil
  defp paid_by(%{custodian_org_id: org_id}), do: org_id

  # === Body handling =====================================================

  # We forward the upstream provider whatever bytes the SDK sent us.
  # GBrainWeb.CacheBodyReader (wired into Plug.Parsers in the endpoint)
  # caches the raw body on /inference/* paths, so by the time we
  # get here the original bytes are in conn.assigns. We still get
  # conn.body_params for parsed-shape inspection (model extraction),
  # but the *forwarded* payload is the original byte sequence — no
  # parse + re-encode in the hot path.
  defp read_body_or_error(conn) do
    case GBrainWeb.CacheBodyReader.read_raw_body(conn) do
      body when is_binary(body) and byte_size(body) <= @max_body_bytes ->
        {:ok, body, conn}

      body when is_binary(body) ->
        {:error, {:body_too_large, conn}}

      nil ->
        # Fallback: body_reader didn't run (test with bypass, raw plug
        # pipeline, etc.). Read directly or re-encode from body_params.
        fallback_read_body(conn)
    end
  end

  defp fallback_read_body(conn) do
    case conn.body_params do
      %Plug.Conn.Unfetched{} ->
        case Plug.Conn.read_body(conn, length: @max_body_bytes) do
          {:ok, body, conn} -> {:ok, body, conn}
          {:more, _, conn} -> {:error, {:body_too_large, conn}}
          {:error, reason} -> {:error, {:body_read, reason}}
        end

      params when is_map(params) ->
        case Jason.encode(params) do
          {:ok, body} -> {:ok, body, conn}
          {:error, reason} -> {:error, {:body_read, reason}}
        end
    end
  end

  defp parse_model(cfg, body) when is_binary(body) do
    case Jason.decode(body) do
      {:ok, parsed} -> Providers.extract_model(cfg, parsed)
      _ -> nil
    end
  end

  defp parse_model(_, _), do: nil

  # === Forward to upstream + record ======================================

  defp forward_and_record(
         conn,
         consumer,
         customer_key,
         provider,
         cfg,
         upstream_path,
         endpoint_label,
         model,
         body,
         idempotency_key,
         started_at
       ) do
    upstream_url = cfg.upstream_base <> upstream_path

    case build_upstream_headers(conn, cfg, provider, customer_key) do
      {:error, :no_api_key} ->
        record!(consumer, customer_key, %{
          provider: Atom.to_string(provider),
          model: model || "unknown",
          endpoint: endpoint_label,
          duration_ms: elapsed_ms(started_at),
          status: "upstream_error",
          idempotency_key: idempotency_key
        })

        # Missing provider key = every tenant call against this provider
        # is dead. Page on it. Logger.error → Sentry via the
        # LoggerHandler wired in GBrain.Application.
        Logger.error(
          "[inference] missing provider key for #{provider} — every tenant " <>
            "call to this provider returns 502 until staging/prod secrets " <>
            "are updated. config_key=:#{provider}_api_key",
          provider: provider,
          endpoint: endpoint_label,
          consumer: inspect(consumer),
          sentry_tags: %{
            inference_provider: Atom.to_string(provider),
            inference_failure: "no_provider_key"
          }
        )

        reply_bad_gateway(conn, :no_provider_key)

      {:ok, headers} ->
        forward_request(
          conn,
          consumer,
          customer_key,
          provider,
          cfg,
          upstream_url,
          endpoint_label,
          model,
          body,
          headers,
          idempotency_key,
          started_at
        )
    end
  end

  defp forward_request(
         conn,
         consumer,
         customer_key,
         provider,
         cfg,
         upstream_url,
         endpoint_label,
         model,
         body,
         headers,
         idempotency_key,
         started_at
       ) do
    case Req.post(
           url: upstream_url,
           headers: headers,
           body: body,
           receive_timeout: @timeout_ms,
           decode_body: false
         ) do
      {:ok, resp} ->
        usage = extract_usage(cfg, resp)
        ok? = resp.status in 200..299

        # Loud warning on 200 OK with no input_tokens: usually means
        # the provider changed response shape and our extractor is
        # silently returning 0-cost. We'd rather see this immediately
        # than discover a month of under-counted spend.
        if ok? and is_nil(usage[:input]) do
          Logger.warning(
            "[inference] 200 OK from #{provider} but extractor returned no input_tokens " <>
              "(model=#{model || "unknown"}) — provider response shape may have drifted"
          )
        end

        # Upstream auth failure = our stored key has been rotated or
        # revoked. Same blast radius as :no_provider_key — page on it.
        if resp.status in [401, 403] do
          Logger.error(
            "[inference] #{provider} returned #{resp.status} — provider key is " <>
              "likely stale or revoked. Rotate via mix credentials.edit + redeploy.",
            provider: provider,
            endpoint: endpoint_label,
            upstream_status: resp.status,
            sentry_tags: %{
              inference_provider: Atom.to_string(provider),
              inference_failure: "upstream_auth_failed"
            }
          )
        end

        # BYOK keys: stamp the row with the provider's error so the
        # workspace settings page can show "your Anthropic balance is
        # too low" instead of the chat UI's generic "couldn't reach
        # this brain." Cleared on the next 2xx. No-op for platform
        # calls (customer_key == nil).
        maybe_stamp_byok_status(customer_key, resp)

        record!(consumer, customer_key, %{
          provider: Atom.to_string(provider),
          model: model || "unknown",
          endpoint: endpoint_label,
          duration_ms: elapsed_ms(started_at),
          status: if(ok?, do: "ok", else: "upstream_error"),
          upstream_status: resp.status,
          input_tokens: usage[:input],
          output_tokens: usage[:output],
          cache_read_input_tokens: usage[:cache_read],
          cache_creation_input_tokens: usage[:cache_write],
          idempotency_key: idempotency_key
        })

        maybe_trip_and_alert(consumer)

        conn
        |> copy_response_headers(resp.headers)
        |> resp(resp.status, redact_body(response_body(resp.body)))
        |> send_resp()
        |> halt()

      {:error, reason} ->
        record!(consumer, customer_key, %{
          provider: Atom.to_string(provider),
          model: model || "unknown",
          endpoint: endpoint_label,
          duration_ms: elapsed_ms(started_at),
          status: "upstream_error",
          idempotency_key: idempotency_key
        })

        reply_bad_gateway(conn, reason)
    end
  end

  # Rewrite client headers for the upstream call: drop the inference
  # token, inject the real provider key, drop hop-by-hop, pass through
  # the provider's configured passthrough headers (anthropic-version,
  # etc.).
  #
  # `customer_key` is the customer's customer-key row (decrypted bytes on
  # `encrypted_key`) or `nil` for system-key calls (env supplies the
  # secret).
  defp build_upstream_headers(conn, cfg, provider, customer_key) do
    case extract_real_secret(customer_key, provider) do
      {:ok, real_key} ->
        passthrough =
          conn.req_headers
          |> Enum.filter(fn {name, _} ->
            downcased = String.downcase(name)
            downcased in Enum.map(cfg.pass_headers, &String.downcase/1)
          end)

        auth = auth_header(cfg.auth, real_key)

        {:ok,
         [auth | passthrough] ++
           [
             {"content-type", "application/json"},
             {"accept", "application/json, text/event-stream"}
           ]}

      {:error, _} = err ->
        err
    end
  end

  defp auth_header({:header, name}, key), do: {String.downcase(name), key}
  defp auth_header({:header, name, prefix}, key), do: {String.downcase(name), prefix <> key}

  # Pull the real upstream credential.
  #
  #   * customer-key row supplied — decrypted bytes are on `encrypted_key`
  #     (Cloak decrypts on schema load).
  #   * No row — read the platform key from Application env.
  defp extract_real_secret(%{encrypted_key: key}, _provider)
       when is_binary(key) and key != "",
       do: {:ok, key}

  defp extract_real_secret(%_{}, _provider),
    do: {:error, :no_api_key}

  defp extract_real_secret(nil, provider) do
    case Application.get_env(:gbrain, :inference)[platform_config_key(provider)] do
      key when is_binary(key) and key != "" -> {:ok, key}
      _ -> {:error, :no_api_key}
    end
  end

  defp platform_config_key(:anthropic), do: :anthropic_api_key
  defp platform_config_key(:openai), do: :openai_api_key

  # Strip headers we shouldn't forward back to the client. Three
  # filters:
  #   * @hop_by_hop — transport headers Plug will recompute
  #   * @strip_response_headers — credential-bearing names (defense in
  #     depth against upstream provider drift echoing the Authorization
  #     it received)
  defp copy_response_headers(conn, headers) when is_map(headers) do
    Enum.reduce(headers, conn, fn {name, values}, acc ->
      lname = String.downcase(to_string(name))

      cond do
        lname in @hop_by_hop ->
          acc

        lname in @strip_response_headers ->
          acc

        true ->
          Enum.reduce(List.wrap(values), acc, fn v, c ->
            put_resp_header(c, lname, to_string(v))
          end)
      end
    end)
  end

  defp copy_response_headers(conn, _), do: conn

  defp response_body(body) when is_binary(body), do: body
  defp response_body(body) when is_list(body), do: IO.iodata_to_binary(body)
  defp response_body(body) when is_map(body), do: Jason.encode!(body)
  defp response_body(_), do: ""

  # Defense in depth: scrub known credential shapes from forwarded
  # response bodies. Anthropic/OpenAI don't currently embed the failing
  # key in error envelopes, but provider drift is real and we'd rather
  # emit a `[REDACTED:anthropic]` placeholder than ship the key to a
  # tenant container that doesn't already have it.
  defp redact_body(body) when is_binary(body), do: GBrain.Secrets.redact(body)

  defp extract_usage(cfg, %Req.Response{} = resp) do
    content_type =
      case resp.headers do
        %{"content-type" => [ct | _]} -> ct
        %{} -> ""
        _ -> ""
      end

    cond do
      String.starts_with?(content_type, "text/event-stream") and is_binary(resp.body) ->
        # Final-event usage extraction — see Providers.extract_streaming_usage.
        lines = String.split(resp.body, ~r/\r?\n/)

        case Providers.extract_streaming_usage(cfg, lines) do
          {:complete, usage} ->
            usage

          {:partial, usage} ->
            # Stream closed before the configured final event. Usage
            # counts may be incomplete — log so operators notice
            # systematic stream-aborts or a provider format change.
            # Defensive `case` on cfg.streaming so a misconfigured
            # provider (streaming: nil but upstream returned SSE) can't
            # turn this warning path into a crash.
            expected =
              case cfg do
                %{streaming: %{final_event: ev}} -> inspect(ev)
                _ -> "(provider has no streaming config — unexpected SSE response)"
              end

            Logger.warning(
              "[inference] SSE stream ended without final event " <>
                "(expected=#{expected}); tokens recorded may be partial"
            )

            usage
        end

      is_binary(resp.body) ->
        case Jason.decode(resp.body) do
          {:ok, parsed} -> Providers.extract_usage(cfg, parsed)
          _ -> %{}
        end

      is_map(resp.body) ->
        Providers.extract_usage(cfg, resp.body)

      true ->
        %{}
    end
  end

  defp elapsed_ms(started_at), do: System.monotonic_time(:millisecond) - started_at

  # === Replies ===========================================================

  defp reply_unauthorized(conn, reason) do
    conn
    |> put_resp_header("www-authenticate", ~s|Bearer realm="gbrain-inference"|)
    |> json_resp(401, %{error: "unauthorized", reason: reason})
  end

  # 60s Retry-After: tenants getting shut off shouldn't hot-retry —
  # the resolution is an operator action (clear_shutoff), not time.
  # 60s is a reasonable "back off and let a human notice" default.
  defp reply_shutoff(conn) do
    conn
    |> put_resp_header("retry-after", "60")
    |> json_resp(429, %{error: "inference_shutoff"})
  end

  # 402 Payment Required: the brain's allowance + customer credits are
  # both below the pre-flight minimum. Resolution is a customer action
  # (top up credits) or a billing-cycle event (next period mints).
  # No Retry-After — the client should stop trying until the user
  # adds credit, not poll us.
  #
  # The wording says "platform credit" instead of just "inference
  # credit" because the previous message ("out of inference credit")
  # reads as "Anthropic/OpenAI ran out of tokens" — a provider-level
  # concept the customer might map to their BYOK key. This is in fact
  # a gbrain-platform-level state (the entitlement has no allowance
  # period to debit against, or the period is fully consumed).
  defp reply_out_of_credit(conn, consumer) do
    json_resp(conn, 402, %{
      error: "out_of_credit",
      message:
        "This brain has run out of credit for this billing period. " <>
          "Add credits at " <> settings_url(consumer) <> " or wait for the next renewal."
    })
  end

  # 402 with a clear "set up your provider key" message when a BYOK
  # brain has no customer_key attached. The brain's openclaw runtime
  # surfaces the message in chat; the URL drops the customer onto the
  # key-setup wizard. Logged at warning level so a flood of these on
  # any one brain shows up in `fly logs` without paging Sentry.
  defp reply_byok_missing_key(conn, {:harness, harness_id} = consumer) do
    Logger.warning(
      "[inference] BYOK harness=#{harness_id} attempted inference without a customer key — refused"
    )

    json_resp(conn, 402, %{
      error: "byok_missing_customer_key",
      message:
        "This brain is on a Bring Your Own Key plan. " <>
          "Add your Anthropic or OpenAI key at " <>
          setup_key_url(consumer) <> " to start using it."
    })
  end

  # 402 when an attachment row is missing AND the plan isn't BYOK.
  # After backfill has run on every target, this branch should be
  # unreachable in steady state — it only fires when something has
  # gone wrong (missed migration, failed provision, manual DB edit).
  # Logged at error level so a single hit pages an operator.
  defp reply_inference_unattached(conn, {:harness, harness_id} = consumer) do
    Logger.error(
      "[inference] harness=#{harness_id} has no inference attachment for the requested " <>
        "provider — refused. Should not happen post-backfill; check the entitlement + " <>
        "harness_*_keys tables for this brain."
    )

    json_resp(conn, 402, %{
      error: "inference_unattached",
      message:
        "This brain isn't set up to use inference yet. " <>
          "Open #{setup_key_url(consumer)} to configure it."
    })
  end

  defp setup_key_url({:harness, harness_id}) do
    GBrainWeb.Endpoint.url() <> "/workspace/harnesses/#{harness_id}/setup-key"
  end

  defp setup_key_url(_), do: GBrainWeb.Endpoint.url() <> "/workspace"

  # Build the brain's Settings URL so the message body in the 402
  # response carries a clickable destination. The openclaw runtime
  # surfaces this string verbatim in the chat error, so customers
  # have one click from "I'm stuck" to the bill + top-up entry point.
  defp settings_url({:harness, harness_id}) do
    GBrainWeb.Endpoint.url() <> "/workspace/harnesses/#{harness_id}/settings"
  end

  defp settings_url(_), do: GBrainWeb.Endpoint.url() <> "/workspace"

  defp reply_error(conn, status, reason) do
    json_resp(conn, status, %{error: reason})
  end

  defp reply_bad_gateway(conn, reason) do
    Logger.warning("[inference] upstream error: #{GBrain.Secrets.redact(inspect(reason))}")

    json_resp(conn, 502, %{error: "upstream_error"})
  end

  defp json_resp(conn, status, body) do
    conn
    |> put_resp_content_type("application/json")
    |> resp(status, Jason.encode!(body))
    |> send_resp()
    |> halt()
  end

  # === Auto-trip + alert =================================================

  # After every successful record_call, ask the Inference layer whether
  # this consumer just crossed its monthly threshold. On a fresh trip,
  # spawn the alert email (Task.start — failure must not block the
  # response). Idempotent because the Inference module short-circuits
  # once the entitlement is already in the shutoff state.
  defp maybe_trip_and_alert(consumer) do
    case Inference.maybe_auto_shutoff(consumer) do
      :ok ->
        :ok

      {:tripped, info} ->
        to = Application.get_env(:gbrain, :inference, []) |> Keyword.get(:alert_to)

        if is_binary(to) and to != "" do
          attrs = %{
            consumer_label: consumer_label(consumer),
            spend_cents: info.spend_cents,
            threshold_cents: info.threshold_cents,
            window_started_at: info.window_started_at,
            recovery_recipe: recovery_recipe(consumer)
          }

          Task.start(fn ->
            case to
                 |> GBrainWeb.Emails.ThresholdTrippedEmail.build(attrs)
                 |> GBrain.Mailer.deliver() do
              {:ok, _} ->
                :ok

              {:error, reason} ->
                Logger.error(
                  "[inference] threshold-tripped alert delivery failed " <>
                    "(consumer=#{inspect(consumer)}): #{inspect(reason)}"
                )
            end
          end)
        end

        :ok
    end
  end

  defp consumer_label({:harness, id}), do: "harness ##{id}"
  defp recovery_recipe({:harness, id}), do: "mix gbrain.harness.inference.usage HARNESS=#{id}"

  # ── BYOK upstream-error surfacing ─────────────────────────────────

  # Platform calls (no customer key): no row to stamp.
  defp maybe_stamp_byok_status(nil, _resp), do: :ok

  defp maybe_stamp_byok_status(customer_key, %Req.Response{status: status})
       when status in 200..299 do
    Inference.Keys.clear_upstream_error(customer_key)
  end

  defp maybe_stamp_byok_status(customer_key, %Req.Response{status: status, body: body})
       when status in 400..499 do
    Inference.Keys.stamp_upstream_error(customer_key, upstream_error_message(body))
  end

  # 5xx is the provider being broken, not the customer's key — don't
  # stamp; that'd show a stale "your key is broken" banner when the
  # real issue was provider downtime.
  defp maybe_stamp_byok_status(_customer_key, _resp), do: :ok

  # Best-effort: pull `body.error.message` (Anthropic + OpenAI share
  # this shape). Falls back to "HTTP <status>" if JSON parse fails or
  # the body doesn't have a message — the timestamp alone is enough
  # for the operator to know the key's been failing.
  defp upstream_error_message(body) when is_binary(body) do
    case Jason.decode(body) do
      {:ok, %{"error" => %{"message" => msg}}} when is_binary(msg) -> msg
      {:ok, %{"error" => msg}} when is_binary(msg) -> msg
      _ -> "non-JSON error response from upstream"
    end
  end

  defp upstream_error_message(body) when is_list(body),
    do: body |> IO.iodata_to_binary() |> upstream_error_message()

  defp upstream_error_message(_), do: "(no body)"
end
