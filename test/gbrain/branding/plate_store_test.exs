defmodule GBrain.Branding.PlateStoreTest do
  use ExUnit.Case, async: true

  alias GBrain.Branding.PlateStore

  # Real tigris config can't be present during the suite — the only
  # values that matter are bucket/access_key_id/secret/region/endpoint.
  # The endpoint and bucket get used to assemble URLs the fake plug
  # asserts against.
  @fake_bucket "test-bucket"
  @fake_endpoint "https://example.test"

  setup do
    original = Application.get_env(:gbrain, :tigris, [])

    on_exit(fn -> Application.put_env(:gbrain, :tigris, original) end)

    Application.put_env(:gbrain, :tigris,
      bucket: @fake_bucket,
      endpoint_url: @fake_endpoint,
      access_key_id: "AKIA-TEST",
      secret_access_key: "secret-test",
      region: "auto"
    )

    :ok
  end

  describe "timestamp/0" do
    test "returns an ISO-8601-basic UTC string with millisecond precision" do
      ts = PlateStore.timestamp()
      assert Regex.match?(~r/\A\d{8}T\d{6}\.\d{1,6}Z\z/, ts)
    end

    test "two consecutive calls produce monotonically increasing strings" do
      ts1 = PlateStore.timestamp()
      Process.sleep(2)
      ts2 = PlateStore.timestamp()
      assert ts1 < ts2
    end
  end

  describe "slugify/1" do
    test "lowercases + kebab-cases" do
      assert PlateStore.slugify("A Kraken Consulting") == "a-kraken-consulting"
    end

    test "collapses punctuation runs" do
      assert PlateStore.slugify("Hello, world! / Owl") == "hello-world-owl"
    end

    test "trims leading + trailing hyphens" do
      assert PlateStore.slugify("---hi---") == "hi"
    end

    test "caps at 60 characters" do
      input = String.duplicate("a", 80)
      assert byte_size(PlateStore.slugify(input)) <= 60
    end

    test "falls back to 'plate' on empty input" do
      assert PlateStore.slugify("") == "plate"
      assert PlateStore.slugify("   ") == "plate"
      assert PlateStore.slugify("!!!") == "plate"
    end
  end

  describe "plate_key/3 + archived_key/3" do
    test "build canonical bucket paths" do
      assert PlateStore.plate_key("20260518T000000.000Z", "kraken", "original.png") ==
               "plates/20260518T000000.000Z/kraken/original.png"

      assert PlateStore.archived_key("20260518T000000.000Z", "kraken", "meta.json") ==
               "_archived/20260518T000000.000Z/kraken/meta.json"
    end
  end

  describe "put/3" do
    test "PUTs to bucket and returns the bucket URL" do
      plug = fn conn ->
        assert conn.method == "PUT"
        assert conn.host == "example.test"
        assert conn.request_path == "/test-bucket/plates/x/y/z.png"

        content_type =
          Plug.Conn.get_req_header(conn, "content-type") |> List.first()

        assert content_type =~ "image/png"

        Plug.Conn.send_resp(conn, 200, "")
      end

      assert {:ok, url} =
               PlateStore.put("plates/x/y/z.png", "BYTES",
                 content_type: "image/png",
                 req_options: [plug: plug]
               )

      assert url == "https://example.test/test-bucket/plates/x/y/z.png"
    end

    test "surfaces upstream HTTP errors" do
      plug = fn conn -> Plug.Conn.send_resp(conn, 500, "boom") end

      assert {:error, {:http_error, 500, _}} =
               PlateStore.put("plates/x/y/z.png", "BYTES", req_options: [plug: plug])
    end
  end

  describe "get/2" do
    test "returns body bytes on 200" do
      plug = fn conn ->
        conn
        |> Plug.Conn.put_resp_content_type("image/png")
        |> Plug.Conn.send_resp(200, "PNG_BYTES")
      end

      assert {:ok, "PNG_BYTES"} =
               PlateStore.get("plates/x/y/z.png", req_options: [plug: plug])
    end

    test "returns :not_found on 404" do
      plug = fn conn -> Plug.Conn.send_resp(conn, 404, "") end

      assert {:error, :not_found} =
               PlateStore.get("plates/x/y/z.png", req_options: [plug: plug])
    end

    test "returns JSON as raw bytes, not decoded map" do
      json = ~s|{"a":1}|

      plug = fn conn ->
        conn
        |> Plug.Conn.put_resp_content_type("application/json")
        |> Plug.Conn.send_resp(200, json)
      end

      assert {:ok, ^json} =
               PlateStore.get("plates/x/y/meta.json", req_options: [plug: plug])
    end
  end

  describe "head/2" do
    test "summarizes response headers on 200" do
      plug = fn conn ->
        conn
        |> Plug.Conn.put_resp_header("content-length", "12345")
        |> Plug.Conn.put_resp_header("content-type", "image/png")
        |> Plug.Conn.put_resp_header("last-modified", "Sun, 18 May 2026 08:00:00 GMT")
        |> Plug.Conn.put_resp_header("etag", "\"deadbeef\"")
        |> Plug.Conn.send_resp(200, "")
      end

      assert {:ok, %{size: 12345, content_type: "image/png", etag: "\"deadbeef\""}} =
               PlateStore.head("plates/x/y/z.png", req_options: [plug: plug])
    end

    test "returns :not_found on 404" do
      plug = fn conn -> Plug.Conn.send_resp(conn, 404, "") end

      assert {:error, :not_found} =
               PlateStore.head("plates/x/y/z.png", req_options: [plug: plug])
    end
  end

  describe "exists?/2" do
    test "true on 200, false on 404" do
      hit = fn conn -> Plug.Conn.send_resp(conn, 200, "") end
      miss = fn conn -> Plug.Conn.send_resp(conn, 404, "") end

      assert PlateStore.exists?("plates/a", req_options: [plug: hit])
      refute PlateStore.exists?("plates/b", req_options: [plug: miss])
    end
  end

  describe "delete/2" do
    test "204 returns :ok" do
      plug = fn conn -> Plug.Conn.send_resp(conn, 204, "") end
      assert :ok = PlateStore.delete("plates/x/y/z.png", req_options: [plug: plug])
    end

    test "404 also returns :ok (idempotent semantics)" do
      plug = fn conn -> Plug.Conn.send_resp(conn, 404, "") end
      assert :ok = PlateStore.delete("plates/x/y/z.png", req_options: [plug: plug])
    end
  end

  describe "list/2" do
    test "parses ListBucketResult XML into key list" do
      xml = """
      <?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <Name>test-bucket</Name>
        <Prefix>plates/x/y/</Prefix>
        <Contents>
          <Key>plates/x/y/original.png</Key>
          <Size>247932</Size>
          <LastModified>2026-05-18T08:00:00Z</LastModified>
          <ETag>"deadbeef"</ETag>
        </Contents>
        <Contents>
          <Key>plates/x/y/meta.json</Key>
          <Size>74</Size>
          <LastModified>2026-05-18T08:00:00Z</LastModified>
          <ETag>"feedface"</ETag>
        </Contents>
      </ListBucketResult>
      """

      plug = fn conn ->
        conn
        |> Plug.Conn.put_resp_content_type("application/xml")
        |> Plug.Conn.send_resp(200, xml)
      end

      assert {:ok, entries} = PlateStore.list("plates/x/y/", req_options: [plug: plug])
      keys = Enum.map(entries, & &1.key)
      assert "plates/x/y/original.png" in keys
      assert "plates/x/y/meta.json" in keys
      assert Enum.find(entries, &(&1.key == "plates/x/y/original.png")).size == 247_932
    end

    test "with delimiter returns %{keys, prefixes}" do
      xml = """
      <?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <Name>test-bucket</Name>
        <Prefix>plates/</Prefix>
        <Delimiter>/</Delimiter>
        <CommonPrefixes>
          <Prefix>plates/20260518T010000.000Z/</Prefix>
        </CommonPrefixes>
        <CommonPrefixes>
          <Prefix>plates/20260518T020000.000Z/</Prefix>
        </CommonPrefixes>
      </ListBucketResult>
      """

      plug = fn conn ->
        conn
        |> Plug.Conn.put_resp_content_type("application/xml")
        |> Plug.Conn.send_resp(200, xml)
      end

      assert {:ok, %{keys: [], prefixes: prefixes}} =
               PlateStore.list("plates/", delimiter: "/", req_options: [plug: plug])

      assert length(prefixes) == 2
      assert "plates/20260518T010000.000Z/" in prefixes
    end
  end

  describe "copy/3" do
    test "PUTs to dst with x-amz-copy-source header" do
      plug = fn conn ->
        assert conn.method == "PUT"
        assert conn.request_path == "/test-bucket/_archived/x/y/z.png"

        src =
          Plug.Conn.get_req_header(conn, "x-amz-copy-source") |> List.first()

        assert src == "/test-bucket/plates/x/y/z.png"

        Plug.Conn.send_resp(conn, 200, "")
      end

      assert :ok =
               PlateStore.copy("plates/x/y/z.png", "_archived/x/y/z.png",
                 req_options: [plug: plug]
               )
    end
  end
end
