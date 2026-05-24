defmodule GBrain.GarryslistTest do
  use ExUnit.Case, async: false

  alias GBrain.Garryslist

  setup do
    prev = Application.get_env(:gbrain, :garryslist)

    Application.put_env(:gbrain, :garryslist,
      base_url: "https://gl.test",
      write_token: "secret-token",
      org_domain: "garryslist.org"
    )

    on_exit(fn -> Application.put_env(:gbrain, :garryslist, prev) end)
    :ok
  end

  defp stub(fun), do: [req_options: [plug: fun]]

  test "apply_change_set posts to /api/change_sets/:id/apply with Bearer + actor" do
    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      body = Jason.decode!(raw)

      assert conn.request_path == "/api/change_sets/42/apply"
      assert ["Bearer secret-token"] = Plug.Conn.get_req_header(conn, "authorization")
      assert body["actor_email"] == "op@garryslist.org"

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.resp(200, Jason.encode!(%{"status" => "applied", "blast_radius" => 3}))
    end

    assert {:ok, %{"status" => "applied", "blast_radius" => 3}} =
             Garryslist.apply_change_set(42, "op@garryslist.org", stub(plug))
  end

  test "revert_change_set posts to the revert action" do
    plug = fn conn ->
      assert conn.request_path == "/api/change_sets/7/revert"
      Plug.Conn.resp(conn, 200, Jason.encode!(%{"status" => "reverted"}))
    end

    assert {:ok, %{"status" => "reverted"}} = Garryslist.revert_change_set(7, nil, stub(plug))
  end

  test "non-2xx surfaces the GL error message" do
    plug = fn conn ->
      Plug.Conn.resp(
        conn,
        422,
        Jason.encode!(%{"status" => "error", "message" => "Refused: not editable"})
      )
    end

    assert {:error, "Refused: not editable"} = Garryslist.apply_change_set(1, nil, stub(plug))
  end

  test "the bearer token is never leaked into a returned error" do
    # Worst case: GL (or anything upstream) echoes the token in an error
    # body. It must come back redacted, never raw, to log or chat.
    plug = fn c ->
      Plug.Conn.resp(
        c,
        500,
        Jason.encode!(%{
          "status" => "error",
          "message" => "upstream failed with Authorization Bearer secret-token"
        })
      )
    end

    assert {:error, msg} = Garryslist.apply_change_set(1, nil, stub(plug))
    refute msg =~ "secret-token"
    assert msg =~ "[REDACTED]"
  end

  test "get_change_set GETs metadata with Bearer (drives the card)" do
    plug = fn conn ->
      assert conn.method == "GET"
      assert conn.request_path == "/api/change_sets/42"
      assert ["Bearer secret-token"] = Plug.Conn.get_req_header(conn, "authorization")

      Plug.Conn.resp(
        conn,
        200,
        Jason.encode!(%{
          "status" => "proposed",
          "requires_elevated_confirm" => true,
          "destructive" => true,
          "confirm_token" => "DELETE"
        })
      )
    end

    assert {:ok, %{"status" => "proposed", "confirm_token" => "DELETE"}} =
             Garryslist.get_change_set(42, stub(plug))
  end

  test "reject_change_set posts to the reject action" do
    plug = fn conn ->
      assert conn.request_path == "/api/change_sets/9/reject"
      Plug.Conn.resp(conn, 200, Jason.encode!(%{"status" => "rejected"}))
    end

    assert {:ok, %{"status" => "rejected"}} = Garryslist.reject_change_set(9, nil, stub(plug))
  end

  test "get_change_set redacts the token from an upstream error" do
    plug = fn c ->
      Plug.Conn.resp(
        c,
        500,
        Jason.encode!(%{"message" => "boom Authorization Bearer secret-token"})
      )
    end

    assert {:error, msg} = Garryslist.get_change_set(1, stub(plug))
    refute msg =~ "secret-token"
  end

  test "unconfigured bridge short-circuits" do
    Application.put_env(:gbrain, :garryslist, base_url: "", write_token: "")
    assert {:error, msg} = Garryslist.apply_change_set(1, nil)
    assert msg =~ "not configured"
    assert {:error, gmsg} = Garryslist.get_change_set(1)
    assert gmsg =~ "not configured"
  end

  test "upload_file posts the image multipart to /api/uploads and returns the URL" do
    plug = fn conn ->
      assert conn.request_path == "/api/uploads"
      assert ["Bearer secret-token"] = Plug.Conn.get_req_header(conn, "authorization")
      [content_type] = Plug.Conn.get_req_header(conn, "content-type")
      assert content_type =~ "multipart/form-data"

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.resp(
        200,
        Jason.encode!(%{"status" => "ok", "url" => "/uploads/remote_edits/abc.png"})
      )
    end

    assert {:ok, %{"url" => "/uploads/remote_edits/abc.png"}} =
             Garryslist.upload_file("PNGBYTES", "image/png", stub(plug))
  end

  test "upload_file surfaces a GL rejection without leaking the token" do
    plug = fn conn ->
      Plug.Conn.resp(conn, 422, Jason.encode!(%{"message" => "Unsupported content type"}))
    end

    assert {:error, "Unsupported content type"} =
             Garryslist.upload_file("x", "image/png", stub(plug))
  end

  describe "base_url scheme gate" do
    test "refuses http:// for a non-loopback host (would leak Bearer in plaintext)" do
      Application.put_env(:gbrain, :garryslist,
        base_url: "http://gl.example.com",
        write_token: "secret-token",
        org_domain: "garryslist.org"
      )

      # Plug stub would respond 200 if we ever reached the wire — the scheme
      # gate must short-circuit before that.
      plug = fn conn ->
        Plug.Conn.resp(conn, 200, Jason.encode!(%{"status" => "applied"}))
      end

      assert {:error, msg} = Garryslist.apply_change_set(42, "op@garryslist.org", stub(plug))
      assert msg =~ "https://"
      assert msg =~ "plaintext"
    end

    test "the scheme gate fires on get_change_set + upload_file too (not just apply)" do
      Application.put_env(:gbrain, :garryslist,
        base_url: "http://gl.example.com",
        write_token: "secret-token",
        org_domain: "garryslist.org"
      )

      assert {:error, msg1} = Garryslist.get_change_set(1)
      assert msg1 =~ "https://"

      assert {:error, msg2} = Garryslist.upload_file("x", "image/png")
      assert msg2 =~ "https://"
    end

    test "https:// passes the gate" do
      plug = fn conn ->
        Plug.Conn.resp(conn, 200, Jason.encode!(%{"status" => "applied"}))
      end

      # base_url already https://gl.test from setup; confirm a normal call still works.
      assert {:ok, %{"status" => "applied"}} =
               Garryslist.apply_change_set(42, "op@garryslist.org", stub(plug))
    end
  end
end
