{
  "targets": [
    {
      "target_name": "cormia_windows_path_security_verifier",
      "sources": ["windows_path_security_verifier.cc"],
      "libraries": ["-ladvapi32"],
      "defines": ["NAPI_VERSION=8"],
      "conditions": [
        ["OS!='win'", {
          "type": "none"
        }]
      ]
    }
  ]
}
