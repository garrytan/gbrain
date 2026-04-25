defmodule GStackWeb.CheckoutController do
  @moduledoc """
  Stripe Checkout: take the brain-creation form, redirect to Stripe,
  and on success create the Brain + BrainEntitlement and enqueue
  provisioning.

  Pre-payment state lives in the session (`pending_brain`) — keeping
  the brain row out of the DB until we know it's paid for. The
  `client_reference_id` carries enough to recover state if the session
  gets dropped.
  """

  use GStackWeb, :controller

  alias GStack.{Accounts, Brains, Customers, Orgs, Plans, Billing.Stripe}

  def create(conn, %{"org_slug" => org_slug, "brain" => brain_attrs}) do
    user = get_session(conn, :user_id) |> load_user()
    name = String.trim(Map.get(brain_attrs, "name", ""))
    slug = String.trim(Map.get(brain_attrs, "slug", ""))
    plan_id = String.trim(Map.get(brain_attrs, "plan_id", ""))

    with org when not is_nil(org) <- user && Orgs.get_by_slug(org_slug),
         true <- Orgs.admin?(org, user) || :not_admin,
         %{} = plan <- Plans.get(plan_id) || :unknown_plan,
         true <- name != "" || :missing_name,
         true <- slug != "" || :missing_slug do
      conn
      |> put_session(:pending_brain, %{
        "org_id" => org.id,
        "name" => name,
        "slug" => slug,
        "plan_id" => plan.id
      })
      |> begin_checkout(plan, user, org)
    else
      :not_admin ->
        conn |> put_flash(:error, "Only admins can create brains.") |> redirect(to: ~p"/")

      :unknown_plan ->
        conn |> put_flash(:error, "Unknown plan tier.") |> redirect(to: ~p"/")

      :missing_name ->
        conn |> put_flash(:error, "Brain name is required.") |> redirect(to: ~p"/")

      :missing_slug ->
        conn |> put_flash(:error, "Brain slug is required.") |> redirect(to: ~p"/")

      _ ->
        conn |> put_flash(:error, "Could not start checkout.") |> redirect(to: ~p"/")
    end
  end

  defp begin_checkout(conn, plan, user, org) do
    with {:ok, price_id} <- Stripe.ensure_price(plan),
         {:ok, %{url: url}} <-
           Stripe.create_checkout_session(price_id,
             success_url:
               GStackWeb.Endpoint.url() <>
                 ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}",
             cancel_url: GStackWeb.Endpoint.url() <> ~p"/orgs/#{org.slug}",
             client_reference_id: "#{user.id}:#{org.id}:#{plan.id}",
             customer_email: user.email
           ) do
      redirect(conn, external: url)
    else
      {:error, reason} ->
        conn
        |> put_flash(:error, "Couldn't start checkout: #{inspect(reason)}")
        |> redirect(to: ~p"/orgs/#{org.slug}")
    end
  end

  def success(conn, %{"session_id" => session_id}) do
    pending = get_session(conn, :pending_brain) || %{}

    with {:ok, session} <- Stripe.retrieve_checkout_session(session_id),
         "paid" <- session["payment_status"],
         {:ok, brain, _entitlement, org} <- finalize(session, pending) do
      {:ok, _job} = Brains.enqueue_provision(brain)

      conn
      |> delete_session(:pending_brain)
      |> put_flash(:info, "Brain '#{brain.name}' is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/orgs/#{org.slug}")
    else
      {:already_provisioned, _brain, org} ->
        conn
        |> delete_session(:pending_brain)
        |> redirect(to: ~p"/orgs/#{org.slug}")

      _ ->
        conn
        |> put_flash(:error, "Something went wrong verifying your payment.")
        |> redirect(to: ~p"/")
    end
  end

  def success(conn, _params) do
    conn |> put_flash(:error, "Missing checkout session.") |> redirect(to: ~p"/")
  end

  defp finalize(session, pending) do
    subscription_id = extract_subscription_id(session)
    customer_id = session["customer"]

    case Brains.get_brain_by_subscription(subscription_id) do
      %GStack.Brains.Brain{} = existing ->
        org = Orgs.get(existing.org_id)
        {:already_provisioned, existing, org}

      nil ->
        with {:ok, {user_id, _org_id_from_ref, _plan_id}} <-
               parse_client_ref(session["client_reference_id"]),
             user when not is_nil(user) <- Accounts.get_user(user_id),
             {:ok, _customer} <-
               if(customer_id, do: Customers.ensure_for_user(user, customer_id), else: {:ok, nil}),
             %{} = pending <- pending,
             org_id <- Map.get(pending, "org_id"),
             org when not is_nil(org) <- org_id && GStack.Repo.get(GStack.Orgs.Org, org_id),
             {:ok, brain} <- create_brain(org, pending),
             {:ok, entitlement} <- Brains.record_entitlement(brain, subscription_id) do
          {:ok, brain, entitlement, org}
        end
    end
  end

  defp create_brain(org, %{"name" => name, "slug" => slug}) do
    Brains.create(org, %{"name" => name, "slug" => slug})
  end

  defp create_brain(_, _), do: {:error, :missing_brain_attrs}

  defp parse_client_ref(ref) when is_binary(ref) do
    case String.split(ref, ":", parts: 3) do
      [user_id_str, org_id_str, plan_id] ->
        with {user_id, ""} <- Integer.parse(user_id_str),
             {org_id, ""} <- Integer.parse(org_id_str) do
          {:ok, {user_id, org_id, plan_id}}
        else
          _ -> {:error, :invalid_ref}
        end

      _ ->
        {:error, :invalid_ref}
    end
  end

  defp parse_client_ref(_), do: {:error, :invalid_ref}

  defp extract_subscription_id(%{"subscription" => sub}) when is_binary(sub), do: sub
  defp extract_subscription_id(%{"subscription" => %{"id" => id}}), do: id
  defp extract_subscription_id(_), do: nil

  defp load_user(nil), do: nil
  defp load_user(id), do: Accounts.get_user(id)
end
