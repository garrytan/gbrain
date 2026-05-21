defmodule GBrain.Infra.Adapters.Fly.GraphQLTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Fly.GraphQL

  # ── allocate_flycast_ip/2 ─────────────────────────────────────

  describe "allocate_flycast_ip/2 — happy path" do
    test "returns the address from the mutation response" do
      transport = fn _q, _v ->
        {:ok,
         %{
           "data" => %{
             "allocateIpAddress" => %{
               "ipAddress" => %{
                 "address" => "fdaa:6f:570d:0:1::5",
                 "type" => "private_v6"
               }
             }
           }
         }}
      end

      assert {:ok, "fdaa:6f:570d:0:1::5"} =
               GraphQL.allocate_flycast_ip("gbrain-tenant-staging-2", transport: transport)
    end

    test "sends the appId + private_v6 mutation with the right variables" do
      {:ok, calls} = Agent.start_link(fn -> [] end)

      transport = fn query, vars ->
        Agent.update(calls, fn c -> c ++ [{query, vars}] end)

        {:ok,
         %{
           "data" => %{
             "allocateIpAddress" => %{
               "ipAddress" => %{"address" => "fdaa::1", "type" => "private_v6"}
             }
           }
         }}
      end

      :ok =
        GraphQL.allocate_flycast_ip("gbrain-tenant-staging-2", transport: transport)
        |> assert_ok!()

      [{query, vars}] = Agent.get(calls, & &1)
      assert query =~ "mutation AllocateIpAddress"
      assert query =~ "allocateIpAddress(input"
      assert vars == %{"appId" => "gbrain-tenant-staging-2", "type" => "private_v6"}
    end
  end

  describe "allocate_flycast_ip/2 — idempotency" do
    test "fetches and returns the existing IP when Fly says 'already allocated'" do
      {:ok, n} = Agent.start_link(fn -> 0 end)

      transport = fn query, _vars ->
        Agent.update(n, fn x -> x + 1 end)

        cond do
          query =~ "mutation AllocateIpAddress" ->
            {:ok, %{"errors" => [%{"message" => "IP already allocated"}]}}

          query =~ "query ListAppIps" ->
            {:ok,
             %{
               "data" => %{
                 "app" => %{
                   "ipAddresses" => %{
                     "nodes" => [
                       %{"type" => "private_v6", "address" => "fdaa::existing"}
                     ]
                   }
                 }
               }
             }}
        end
      end

      assert {:ok, "fdaa::existing"} =
               GraphQL.allocate_flycast_ip("foo", transport: transport)

      # Two calls: the failed mutation, then the list query.
      assert Agent.get(n, & &1) == 2
    end

    test "matches several phrasings Fly uses for already-allocated" do
      for msg <- [
            "IP already allocated",
            "private_v6 already exists for this app",
            "duplicate IP allocation"
          ] do
        transport = fn query, _vars ->
          cond do
            query =~ "mutation" ->
              {:ok, %{"errors" => [%{"message" => msg}]}}

            query =~ "query" ->
              {:ok,
               %{
                 "data" => %{
                   "app" => %{
                     "ipAddresses" => %{
                       "nodes" => [%{"type" => "private_v6", "address" => "fdaa::1"}]
                     }
                   }
                 }
               }}
          end
        end

        assert {:ok, "fdaa::1"} = GraphQL.allocate_flycast_ip("x", transport: transport),
               "expected idempotent :ok for message #{inspect(msg)}"
      end
    end

    test "returns an error if 'already allocated' but no private_v6 in the list" do
      transport = fn query, _vars ->
        cond do
          query =~ "mutation" ->
            {:ok, %{"errors" => [%{"message" => "already allocated"}]}}

          query =~ "query" ->
            {:ok,
             %{
               "data" => %{
                 "app" => %{
                   "ipAddresses" => %{
                     "nodes" => [%{"type" => "v6", "address" => "2604::1"}]
                   }
                 }
               }
             }}
        end
      end

      assert {:error, :no_private_v6_after_already_allocated_error} =
               GraphQL.allocate_flycast_ip("x", transport: transport)
    end
  end

  describe "allocate_flycast_ip/2 — error paths" do
    test "surfaces a non-idempotent GraphQL error verbatim" do
      transport = fn _q, _v ->
        {:ok,
         %{
           "errors" => [
             %{"message" => "Unauthorized", "extensions" => %{"code" => "UNAUTHENTICATED"}}
           ]
         }}
      end

      assert {:error, {:graphql_errors, errors}} =
               GraphQL.allocate_flycast_ip("x", transport: transport)

      assert hd(errors)["message"] == "Unauthorized"
    end

    test "surfaces an HTTP/transport error verbatim" do
      transport = fn _q, _v -> {:error, :nxdomain} end

      assert {:error, :nxdomain} =
               GraphQL.allocate_flycast_ip("x", transport: transport)
    end

    test "surfaces an unexpected response shape" do
      transport = fn _q, _v -> {:ok, %{"data" => %{"allocateIpAddress" => nil}}} end

      assert {:error, {:unexpected_graphql_body, _}} =
               GraphQL.allocate_flycast_ip("x", transport: transport)
    end
  end

  # ── list_ip_addresses/2 ───────────────────────────────────────

  describe "list_ip_addresses/2" do
    test "returns parsed nodes" do
      transport = fn _q, _v ->
        {:ok,
         %{
           "data" => %{
             "app" => %{
               "ipAddresses" => %{
                 "nodes" => [
                   %{"type" => "private_v6", "address" => "fdaa::1"},
                   %{"type" => "v6", "address" => "2604::a"}
                 ]
               }
             }
           }
         }}
      end

      assert {:ok, ips} =
               GraphQL.list_ip_addresses("gbrain-tenant-staging-2", transport: transport)

      assert ips == [
               %{type: "private_v6", address: "fdaa::1"},
               %{type: "v6", address: "2604::a"}
             ]
    end

    test "returns empty list when app has no IPs" do
      transport = fn _q, _v ->
        {:ok, %{"data" => %{"app" => %{"ipAddresses" => %{"nodes" => []}}}}}
      end

      assert {:ok, []} = GraphQL.list_ip_addresses("x", transport: transport)
    end

    test "returns :app_not_found when GraphQL says app is nil" do
      transport = fn _q, _v -> {:ok, %{"data" => %{"app" => nil}}} end

      assert {:error, :app_not_found} =
               GraphQL.list_ip_addresses("nonesuch", transport: transport)
    end

    test "surfaces GraphQL errors" do
      transport = fn _q, _v -> {:ok, %{"errors" => [%{"message" => "boom"}]}} end

      assert {:error, {:graphql_errors, [%{"message" => "boom"}]}} =
               GraphQL.list_ip_addresses("x", transport: transport)
    end

    test "surfaces transport errors" do
      transport = fn _q, _v -> {:error, :timeout} end

      assert {:error, :timeout} =
               GraphQL.list_ip_addresses("x", transport: transport)
    end

    test "sends the right query + variables" do
      {:ok, calls} = Agent.start_link(fn -> [] end)

      transport = fn query, vars ->
        Agent.update(calls, fn c -> c ++ [{query, vars}] end)
        {:ok, %{"data" => %{"app" => %{"ipAddresses" => %{"nodes" => []}}}}}
      end

      {:ok, []} = GraphQL.list_ip_addresses("gbrain-tenant-staging-2", transport: transport)

      [{query, vars}] = Agent.get(calls, & &1)
      assert query =~ "query ListAppIps"
      assert query =~ "ipAddresses"
      assert vars == %{"appName" => "gbrain-tenant-staging-2"}
    end

    test "returns :unexpected_graphql_body when the response shape isn't recognized" do
      # Defends against Fly silently changing the schema — a body we
      # don't understand should surface clearly, not crash deeper.
      transport = fn _q, _v -> {:ok, %{"data" => %{"something_else" => 1}}} end

      assert {:error, {:unexpected_graphql_body, %{"data" => _}}} =
               GraphQL.list_ip_addresses("x", transport: transport)
    end
  end

  # ── helpers ────────────────────────────────────────────────────

  defp assert_ok!({:ok, _}), do: :ok
  defp assert_ok!(other), do: flunk("expected :ok, got #{inspect(other)}")
end
