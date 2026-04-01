# Normalize REMOTE_ADDR from Fly.io's Fly-Client-IP header.
#
# Fly.io sets Fly-Client-IP to the true client IP, but REMOTE_ADDR
# contains the Fly proxy IP. Without this middleware, req.ip,
# request.remote_ip, and Rails request logging all see the proxy IP
# instead of the real client.
#
# Must be inserted before all other middleware so the entire stack
# (Rack::Attack, ActionDispatch::RemoteIp, Rails::Rack::Logger, etc.)
# sees the correct client IP.
class FlyClientIpMiddleware
  def initialize(app)
    @app = app
  end

  def call(env)
    fly_ip = env["HTTP_FLY_CLIENT_IP"]
    env["REMOTE_ADDR"] = fly_ip if fly_ip.present?
    @app.call(env)
  end
end
