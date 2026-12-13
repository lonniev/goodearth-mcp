- tollbooth-dpyc 0.139.0 → 0.140.0. Kind-1059 gift wraps for Allow Access
  challenges (`request_npub_proof`, `request_peer_grant`, and
  `request_signature`, all through `send_approval_request`) carry the outer
  tag `["t", "dpyc-approval"]` beside the recipient `p` tag, so Watchifier
  wakes the Apple Watch. The gift-wrap builder takes optional `outer_tags`
  (default none), so an ordinary DM's wrap keeps `p` and `expiration` only.
  This service does not build those wraps.
