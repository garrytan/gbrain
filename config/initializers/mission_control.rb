# Disable Mission Control's HTTP Basic auth since we use Rails route constraints
# to check admin status before the engine is mounted
MissionControl::Jobs.http_basic_auth_enabled = false
