use anyhow::Context;
use serde::Deserialize;
use std::path::Path;
use tokio::process::{Child, Command};

#[derive(Deserialize)]
#[serde(default)]
pub struct Options {
    pub max_upload_mb: u64,
    pub device_https_enabled: bool,
    pub device_certfile: String,
    pub device_keyfile: String,
    pub portal_redirect_proxy_ip: String,
    pub portal_redirect_host: String,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            max_upload_mb: 512,
            device_https_enabled: false,
            device_certfile: "fullchain.pem".into(),
            device_keyfile: "privkey.pem".into(),
            portal_redirect_proxy_ip: String::new(),
            portal_redirect_host: String::new(),
        }
    }
}
impl Options {
    pub fn portal_redirect(&self) -> anyhow::Result<Option<(std::net::IpAddr, String)>> {
        let ip_raw = self.portal_redirect_proxy_ip.trim();
        let host_raw = self.portal_redirect_host.trim();
        let parsed_ip = if ip_raw.is_empty() {
            None
        } else {
            Some(
                ip_raw
                    .parse::<std::net::IpAddr>()
                    .context("portal_redirect_proxy_ip must be a valid IP address")?,
            )
        };
        let parsed_host = if host_raw.is_empty() {
            None
        } else {
            anyhow::ensure!(
                valid_portal_host(host_raw),
                "portal_redirect_host must be a valid hostname"
            );
            Some(host_raw.to_ascii_lowercase())
        };
        Ok(match (parsed_ip, parsed_host) {
            (Some(ip), Some(host)) => Some((ip, host)),
            _ => None,
        })
    }
}
fn valid_portal_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    })
}
pub async fn load() -> anyhow::Result<Options> {
    let path = Path::new("/data/options.json");
    if path.exists() {
        Ok(crate::store::read_json(path).await?)
    } else {
        Ok(Options::default())
    }
}
pub fn nginx_config(options: &Options) -> anyhow::Result<String> {
    for name in [&options.device_certfile, &options.device_keyfile] {
        anyhow::ensure!(
            !name.is_empty()
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
                && !name.starts_with('.')
                && !name.contains(".."),
            "TLS options must be filenames inside /ssl"
        );
    }
    let portal_block = if let Some((proxy_ip, portal_host)) = options.portal_redirect()? {
        format!(
            r#"  location = /carrot-web {{
   if ($remote_addr != "{proxy_ip}") {{ return 404; }}
   if ($host != "{portal_host}") {{ return 404; }}
   limit_req zone=device burst=60 nodelay;
   limit_req_status 429;
   limit_conn connections 16;
   proxy_pass http://127.0.0.1:8098;
   proxy_http_version 1.1;
   proxy_set_header Connection "";
   proxy_set_header Host $host;
   proxy_set_header X-Forwarded-Proto https;
   proxy_set_header X-Request-ID $request_id;
   proxy_read_timeout 10s;
  }}
"#
        )
    } else {
        String::new()
    };
    Ok(format!(
        r#"pid /tmp/hars-nginx.pid;
worker_processes auto;
error_log /dev/stderr warn;
events {{ worker_connections 256; }}
http {{
 log_format diagnostics escape=json '{{"event":"nginx_complete","ts":$msec,"nginx_id":"$request_id","rust_id":"$upstream_http_x_request_id","status":$status,"request_s":$request_time,"upstream_connect_s":"$upstream_connect_time","upstream_header_s":"$upstream_header_time","upstream_response_s":"$upstream_response_time","request_bytes":$request_length,"response_bytes":$bytes_sent}}';
 access_log /dev/stdout diagnostics;
 client_body_temp_path /tmp/hars-nginx-body;
 proxy_temp_path /tmp/hars-nginx-proxy;
 limit_req_zone $binary_remote_addr zone=device:1m rate=30r/s;
 limit_conn_zone $binary_remote_addr zone=connections:1m;
 upstream device_backend {{
  server 127.0.0.1:8098;
  keepalive 16;
 }}
 server {{
  listen 8443 ssl;
  ssl_certificate /ssl/{cert};
  ssl_certificate_key /ssl/{key};
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_session_tickets off;
  client_max_body_size 8200k;
  client_body_timeout 30s;
  location /api/device/ {{
   limit_req zone=device burst=60 nodelay;
   limit_req_status 429;
   limit_conn connections 16;
   proxy_pass http://device_backend;
   proxy_http_version 1.1;
   proxy_set_header Connection "";
   proxy_set_header Host $host;
   proxy_set_header X-Forwarded-Proto https;
   proxy_set_header X-Request-ID $request_id;
   proxy_request_buffering off;
   proxy_read_timeout 180s;
  }}
{portal_block}  location / {{ return 404; }}
 }}
}}
"#,
        cert = options.device_certfile,
        key = options.device_keyfile,
        portal_block = portal_block
    ))
}
pub async fn start_nginx(options: &Options) -> anyhow::Result<Option<Child>> {
    if !options.device_https_enabled {
        return Ok(None);
    }
    let config = nginx_config(options)?;
    for name in [&options.device_certfile, &options.device_keyfile] {
        anyhow::ensure!(
            tokio::fs::metadata(Path::new("/ssl").join(name))
                .await?
                .is_file(),
            "TLS file missing"
        );
    }
    let path = "/tmp/hars-nginx.conf";
    tokio::fs::write(path, config).await?;
    anyhow::ensure!(
        Command::new("nginx")
            .args(["-t", "-c", path])
            .status()
            .await?
            .success(),
        "nginx configuration check failed"
    );
    let mut child = Command::new("nginx")
        .args(["-c", path, "-g", "daemon off;"])
        .kill_on_drop(true)
        .spawn()?;
    let start = std::time::Instant::now();
    let ready = async {
        loop {
            anyhow::ensure!(
                child.try_wait()?.is_none(),
                "nginx exited before TLS became ready"
            );
            if tokio::net::TcpStream::connect("127.0.0.1:8443")
                .await
                .is_ok()
            {
                return Ok::<_, anyhow::Error>(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), ready)
        .await
        .context("nginx TLS startup deadline exceeded")??;
    tracing::info!(
        startup_us = start.elapsed().as_micros() as u64,
        "nginx_tls_ready"
    );
    Ok(Some(child))
}
