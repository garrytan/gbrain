defmodule GStackWeb.AdminTenantsLive do
  use GStackWeb, :live_view

  alias GStack.Tenants

  @refresh_ms 2_000

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket), do: :timer.send_interval(@refresh_ms, :refresh)

    {:ok,
     socket
     |> assign(:form, to_form(%{"slug" => "", "plan_id" => "starter", "region" => "local"}))
     |> load_tenants()}
  end

  @impl true
  def handle_event("create", %{"slug" => slug} = params, socket) do
    attrs = %{slug: slug, plan_id: params["plan_id"], region: params["region"]}

    case Tenants.provision(attrs) do
      {:ok, _tenant} ->
        {:noreply,
         socket
         |> put_flash(:info, "Provisioning \"#{slug}\"")
         |> assign(:form, to_form(%{"slug" => "", "plan_id" => "starter", "region" => "local"}))
         |> load_tenants()}

      {:error, %Ecto.Changeset{} = cs} ->
        {:noreply,
         socket |> put_flash(:error, error_summary(cs)) |> assign(:form, to_form(params))}

      {:error, other} ->
        {:noreply, put_flash(socket, :error, inspect(other))}
    end
  end

  def handle_event("start", %{"id" => id}, socket) do
    tenant = Tenants.get!(id)

    if tenant.machine_id do
      _ = GStack.Infra.MachineAdapter.adapter().start_machine(tenant.machine_id)
    end

    {:noreply, load_tenants(socket)}
  end

  def handle_event("stop", %{"id" => id}, socket) do
    tenant = Tenants.get!(id)

    if tenant.machine_id do
      _ = GStack.Infra.MachineAdapter.adapter().stop_machine(tenant.machine_id)
    end

    {:noreply, load_tenants(socket)}
  end

  def handle_event("destroy", %{"id" => id}, socket) do
    tenant = Tenants.get!(id)
    {:ok, _} = Tenants.teardown(tenant)
    {:noreply, socket |> put_flash(:info, "Tearing down \"#{tenant.slug}\"") |> load_tenants()}
  end

  @impl true
  def handle_info(:refresh, socket), do: {:noreply, load_tenants(socket)}

  defp load_tenants(socket), do: assign(socket, :tenants, Tenants.list())

  defp error_summary(%Ecto.Changeset{errors: errors}) do
    errors
    |> Enum.map(fn {field, {msg, _}} -> "#{field} #{msg}" end)
    |> Enum.join(", ")
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="max-w-5xl mx-auto p-6 space-y-8">
      <header>
        <p class="tracking-caps text-primary mb-2">Fleet</p>
        <h1 class="display text-4xl">All brains</h1>
        <p class="text-sm opacity-70 mt-2">
          Operator view — provision, start, stop, destroy. Users never see this page.
        </p>
      </header>

      <section class="card bg-base-200 p-4">
        <.form for={@form} phx-submit="create" class="flex gap-2 items-end flex-wrap">
          <label class="form-control">
            <span class="label-text">Slug</span>
            <input
              name="slug"
              value={@form[:slug].value}
              class="input input-bordered"
              placeholder="alice"
            />
          </label>
          <label class="form-control">
            <span class="label-text">Plan</span>
            <input
              name="plan_id"
              value={@form[:plan_id].value}
              class="input input-bordered"
            />
          </label>
          <label class="form-control">
            <span class="label-text">Region</span>
            <input
              name="region"
              value={@form[:region].value}
              class="input input-bordered"
            />
          </label>
          <button class="btn btn-primary" type="submit">Provision</button>
        </.form>
      </section>

      <section>
        <table class="table">
          <thead>
            <tr>
              <th>Slug</th>
              <th>Status</th>
              <th>Machine</th>
              <th>Endpoint</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr :for={t <- @tenants} id={"tenant-#{t.id}"}>
              <td class="font-mono">{t.slug}</td>
              <td>
                <span class={"badge " <> status_badge(t.status)}>{t.status}</span>
              </td>
              <td class="font-mono text-xs">{t.machine_id || "—"}</td>
              <td class="font-mono text-xs">
                {if t.host && t.port, do: "#{t.host}:#{t.port}", else: "—"}
              </td>
              <td class="flex gap-2">
                <button
                  class="btn btn-xs"
                  phx-click="start"
                  phx-value-id={t.id}
                  disabled={is_nil(t.machine_id)}
                >
                  Start
                </button>
                <button
                  class="btn btn-xs"
                  phx-click="stop"
                  phx-value-id={t.id}
                  disabled={is_nil(t.machine_id)}
                >
                  Stop
                </button>
                <button
                  class="btn btn-xs btn-error"
                  phx-click="destroy"
                  phx-value-id={t.id}
                  data-confirm={"Destroy #{t.slug}? This cannot be undone."}
                >
                  Destroy
                </button>
              </td>
            </tr>
            <tr :if={@tenants == []}>
              <td colspan="5" class="text-center opacity-60 py-8">No tenants yet.</td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
    """
  end

  defp status_badge(:running), do: "badge-success"
  defp status_badge(:ready_for_onboarding), do: "badge-info"
  defp status_badge(:provisioning), do: "badge-warning"
  defp status_badge(:pending), do: "badge-ghost"
  defp status_badge(:degraded), do: "badge-warning"
  defp status_badge(:suspended), do: "badge-neutral"
  defp status_badge(:past_due), do: "badge-error"
  defp status_badge(:archived), do: "badge-ghost"
  defp status_badge(_), do: "badge-ghost"
end
