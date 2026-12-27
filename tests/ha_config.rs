use roadviewer_hars::ha::{Options, nginx_config};
#[test]
fn tls_configuration_restricts_external_paths_and_omits_credentials_from_diagnostics() {
    let options = Options::default();
    let config = nginx_config(&options).unwrap();
    assert!(config.contains("location /api/device/"));
    for directive in [
        "upstream device_backend {",
        "server 127.0.0.1:8098;",
        "keepalive 16;",
        "proxy_pass http://device_backend;",
        "proxy_http_version 1.1;",
        "proxy_set_header Connection \"\";",
        "proxy_request_buffering off;",
    ] {
        assert!(config.contains(directive), "{directive}");
    }
    assert!(config.contains("proxy_set_header X-Request-ID $request_id;"));
    assert!(config.contains("location / { return 404; }"));
    assert!(!config.contains("location = /carrot-web"));
    assert_eq!(config.matches("limit_conn connections 16;").count(), 1);
    assert_eq!(config.matches("limit_conn connections").count(), 1);
    assert!(
        !config.contains("$http_authorization")
            && !config.contains("$request_body")
            && !config.contains("$request_uri")
    );
    for name in ["../secret.pem", "a;return 200;", "/ssl/key", "a\n}", ""] {
        let options = Options {
            device_certfile: name.into(),
            ..Options::default()
        };
        assert!(nginx_config(&options).is_err());
    }
}

#[test]
fn portal_redirect_nginx_block_enforces_proxy_ip_and_host() {
    let options = Options {
        portal_redirect_proxy_ip: "192.168.1.203".into(),
        portal_redirect_host: "Home.Prandiel.Dev".into(),
        ..Options::default()
    };
    let config = nginx_config(&options).unwrap();
    assert!(config.contains("location = /carrot-web {"));
    assert_eq!(config.matches("limit_conn connections 16;").count(), 2);
    assert_eq!(config.matches("limit_conn connections").count(), 2);
    assert!(config.contains("if ($remote_addr != \"192.168.1.203\") { return 404; }"));
    assert!(config.contains("if ($host != \"home.prandiel.dev\") { return 404; }"));
    assert!(config.contains("proxy_pass http://127.0.0.1:8098;"));

    for bad_ip in ["192.168.1.203;return 200;", "not-an-ip", "192.168.1.0/24"] {
        let bad = Options {
            portal_redirect_proxy_ip: bad_ip.into(),
            portal_redirect_host: "home.prandiel.dev".into(),
            ..Options::default()
        };
        assert!(nginx_config(&bad).is_err(), "expected err for ip {bad_ip}");
    }
    for bad_host in [
        "home.prandiel.dev;return 200;",
        "-bad.example.com",
        "bad..example.com",
        "home.prandiel.dev:8099",
    ] {
        let bad = Options {
            portal_redirect_proxy_ip: "192.168.1.203".into(),
            portal_redirect_host: bad_host.into(),
            ..Options::default()
        };
        assert!(
            nginx_config(&bad).is_err(),
            "expected err for host {bad_host}"
        );
    }
}

#[test]
fn addon_config_enables_homeassistant_api_for_core_events() {
    let config_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("roadviewer_hars")
        .join("config.yaml");
    let text = std::fs::read_to_string(&config_path).unwrap();
    assert!(
        text.lines().any(|line| line.trim() == "hassio_api: true"),
        "config.yaml must keep hassio_api: true"
    );
    assert!(
        text.lines()
            .any(|line| line.trim() == "homeassistant_api: true"),
        "config.yaml must enable homeassistant_api: true for HA Core event publishing"
    );
}
