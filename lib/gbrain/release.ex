defmodule GBrain.Release do
  @moduledoc """
  Used for executing DB release tasks when run in production without Mix
  installed.
  """
  @app :gbrain

  def migrate do
    load_app()

    for repo <- repos() do
      {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :up, all: true))
    end
  end

  def rollback(repo, version) do
    load_app()
    {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :down, to: version))
  end

  @doc """
  Stamp inference attachment rows for harnesses that don't have them.
  Callable from a Mix-less release:

      /app/bin/gbrain eval 'GBrain.Release.backfill_attachments(apply: true)'

  See `GBrain.Inference.AttachmentsBackfill` for the rules.
  """
  def backfill_attachments(opts \\ []) do
    # `bin/gbrain eval` runs inside the already-started release; do NOT
    # re-start the app here (it'd hit :eaddrinuse on the endpoint port).
    # The Repo + plan catalog are already available.
    GBrain.Inference.AttachmentsBackfill.run(opts)
  end

  @doc """
  Provision three demo harnesses under `email` showing the three
  attachment states: Explorer (`:platform`), BYOK with a customer
  key (`:customer`), and BYOK without a key (no row → workspace
  redirects to /setup-key, ministry shows em-dashes).

      /app/bin/gbrain eval 'GBrain.Release.provision_demo_harnesses("brad@overton.xyz")'

  Useful for demoing the new ministry inference column without
  going through Stripe. The fake customer key bypasses provider
  validation via a stub validator — it'll never be used for an
  actual upstream call (the demo brain just stays unattached at
  the proxy layer if anyone tries).

  Returns a map of the three created harness IDs.
  """
  def provision_demo_harnesses(email) when is_binary(email) do
    # See note in `backfill_attachments/1`: app is already started.
    import Ecto.Query

    user = GBrain.Accounts.find_or_create_user_by_email!(email)

    org =
      case GBrain.Orgs.list_for_user(user) do
        [%GBrain.Orgs.Org{} = o | _] ->
          o

        [] ->
          {:ok, o} =
            GBrain.Orgs.create_with_owner(user, %{"name" => default_org_name(email)})

          o
      end

    h_explorer = insert_harness!(org, "Demo · Explorer")
    {:ok, _} = GBrain.Harnesses.record_entitlement(h_explorer, nil, "explorer")

    # Provision the BYOK brains BEFORE setting a customer key. attach_for_plan
    # inserts nothing for BYOK + no-org-key, so these stay unattached.
    h_byok_open = insert_harness!(org, "Demo · BYOK (no key)")
    {:ok, _} = GBrain.Harnesses.record_entitlement(h_byok_open, nil, "bring-your-own-key")

    h_byok_keyed = insert_harness!(org, "Demo · BYOK (keyed)")
    {:ok, _} = GBrain.Harnesses.record_entitlement(h_byok_keyed, nil, "bring-your-own-key")

    # Set a fake customer key for the org with the stub validator.
    # set_customer_key fans out to every BYOK harness in the org —
    # both BYOK brains above get a :customer attachment.
    stub = fn _ -> :ok end

    {:ok, _} =
      GBrain.Inference.Anthropic.Keys.set_customer_key(
        user,
        "sk-ant-DEMO-FAKE-AAAA",
        validator: stub
      )

    {:ok, _} =
      GBrain.Inference.OpenAI.Keys.set_customer_key(
        user,
        "sk-proj-DEMO-FAKE-BBBB",
        validator: stub
      )

    # Strip the BYOK-open brain's attachments so it shows the
    # "unattached" state in the ministry. This is the demo's third
    # row; the customer-key fanout above attached it like the other
    # BYOK brain, but the demo wants to show what a brain with no
    # key on file looks like.
    GBrain.Repo.delete_all(
      from(ha in GBrain.Inference.Anthropic.HarnessKey,
        where: ha.harness_id == ^h_byok_open.id
      )
    )

    GBrain.Repo.delete_all(
      from(ha in GBrain.Inference.OpenAI.HarnessKey,
        where: ha.harness_id == ^h_byok_open.id
      )
    )

    %{
      explorer: h_explorer.id,
      byok_keyed: h_byok_keyed.id,
      byok_open: h_byok_open.id
    }
  end

  @doc """
  Mint a single-use assume-identity URL for staging. Run inside the
  staging container so the token is signed with staging's
  secret_key_base:

      /app/bin/gbrain rpc \\
        'GBrain.Release.mint_assume_url("brad@overton.xyz", "/workspace/harnesses/57/chats")'

  Returns the URL as a string. Paste into a browser; URL stops working
  after one click.
  """
  def mint_assume_url(email, path) when is_binary(email) and is_binary(path) do
    case GBrain.Accounts.get_user_by_email(email) do
      nil ->
        {:error, "No user with email #{inspect(email)} on this target."}

      user ->
        token = GBrain.Accounts.AssumeToken.mint(user.id)
        # PHX_HOST is the deployed host (gbrain.lol on staging, etc.);
        # set in targets/<target>/fly.toml. Read directly to avoid
        # crossing the GBrain → GBrainWeb boundary.
        host = System.get_env("PHX_HOST") || "localhost"
        normalized = if String.starts_with?(path, "/"), do: path, else: "/" <> path
        "https://#{host}/dev/assume/#{token}/visit#{normalized}"
    end
  end

  defp insert_harness!(%GBrain.Orgs.Org{id: org_id}, name) do
    case %{"org_id" => org_id, "name" => name}
         |> GBrain.Harnesses.Harness.create_changeset()
         |> GBrain.Repo.insert() do
      {:ok, h} -> h
      {:error, cs} -> raise "Harness insert failed: #{inspect(cs.errors)}"
    end
  end

  defp default_org_name(email) do
    local = email |> String.split("@", parts: 2) |> List.first()
    "#{local}'s org"
  end

  defp repos do
    Application.fetch_env!(@app, :ecto_repos)
  end

  defp load_app do
    # Many platforms require SSL when connecting to the database
    Application.ensure_all_started(:ssl)
    Application.ensure_loaded(@app)
  end
end
