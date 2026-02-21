# Thin HTTP module for JSON API clients.
# Services include this and rescue their own errors.
#
# Usage:
#   class MyService
#     include HttpJsonClient
#     def fetch_data
#       http_get("https://api.example.com/data", params: { key: "abc" })
#     end
#   end
module HttpJsonClient
  # Returns parsed JSON (Hash or Array). Raises Net::HTTP errors on failure.
  # TODO: Connection reuse (Net::HTTP.start) when volumes justify it
  def http_get(url, params: {}, headers: {}, timeout: 15)
    uri = URI(url)
    uri.query = URI.encode_www_form(params) if params.any?

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = (uri.scheme == "https")
    http.open_timeout = timeout
    http.read_timeout = timeout

    request = Net::HTTP::Get.new(uri)
    headers.each { |k, v| request[k] = v }
    request["Accept"] = "application/json"

    response = http.request(request)
    JSON.parse(response.body)
  end
end
