# Smog Watch Punjab - one-shot verification (Grafana + Prometheus + alert rules + compose)
# Run from repo root:  powershell -ExecutionPolicy Bypass -File .\scripts\verify_observability.ps1
param(
  [string]$Prom      = "http://localhost:9090",
  [string]$Grafana   = "http://localhost:3000",
  [string]$GrafUser  = "admin",
  [string]$GrafPass  = "admin",
  [string]$Dash      = "monitoring/grafana/dashboards/smog_watch.json",
  [int]$Workers      = 4
)

$script:pass = 0; $script:fail = 0; $script:warn = 0
function Ok($m)  { Write-Host "[PASS] $m" -ForegroundColor Green;  $script:pass++ }
function Bad($m) { Write-Host "[FAIL] $m" -ForegroundColor Red;    $script:fail++ }
function Wrn($m) { Write-Host "[WARN] $m" -ForegroundColor Yellow; $script:warn++ }
function Hdr($m) { Write-Host ""; Write-Host "=== $m ===" -ForegroundColor Cyan }

function PQ($q) {
  $o = @{ ok = $false; n = 0; val = ""; err = "" }
  try {
    $u = "$Prom/api/v1/query?query=" + [uri]::EscapeDataString($q)
    $r = Invoke-RestMethod -Uri $u -TimeoutSec 20
    if ($r.status -eq "success") {
      $o.ok = $true
      $res = @($r.data.result | Where-Object { $_ })
      $o.n = $res.Count
      if ($o.n -gt 0) {
        $o.val = ($res | Select-Object -First 3 | ForEach-Object { [string]$_.value[1] }) -join ", "
      }
    }
  } catch { $o.err = $_.Exception.Message }
  return $o
}

function Get-Panels($items) {
  foreach ($p in $items) {
    $p
    if ($p.panels) { Get-Panels $p.panels }
  }
}

function Get-MetricTokens($expr) {
  $x = $expr -replace '"[^"]*"', '' -replace '\{[^}]*\}', '' -replace '\[[^\]]*\]', ''
  $x = $x -replace '(?i)\b(by|without|on|ignoring)\s*\([^)]*\)', ''
  $skip = '^(histogram_quantile|label_replace|label_join|sort_desc|clamp_min|clamp_max|group_left|group_right|count_values|[a-z_]+_over_time)$'
  $out = @()
  foreach ($m in [regex]::Matches($x, '[a-zA-Z_:][a-zA-Z0-9_:]*')) {
    $t = $m.Value
    if ($t.Contains("_") -and ($t -notmatch $skip)) { $out += $t }
  }
  return ($out | Select-Object -Unique)
}

# ---------------------------------------------------------------- A. compose file
Hdr "A. docker-compose.yml checks"
if (Test-Path "docker-compose.yml") {
  $raw = Get-Content "docker-compose.yml" -Raw
  if ($raw -match "\.env\.example") { Bad "docker-compose.yml mentions .env.example (must use .env)" } else { Ok "no .env.example reference in compose" }
  if (Test-Path ".env") { Ok ".env exists" } else { Bad ".env missing (copy from .env.example)" }
  try {
    $cfg = (docker compose --profile tools config --format json 2>$null) | Out-String | ConvertFrom-Json
    $names = @($cfg.services.PSObject.Properties.Name)
    $sg = $names | Where-Object { $_ -match "sensor" } | Select-Object -First 1
    if ($sg) {
      $rp = $cfg.services.$sg.restart
      if ([string]::IsNullOrEmpty($rp) -or $rp -eq "no") { Ok "$sg has no restart policy" } else { Bad "$sg restart policy is '$rp' (must be none)" }
    } else { Wrn "no sensor service found in compose" }
    if ($cfg.services.grafana) {
      $cond = $cfg.services.grafana.depends_on.prometheus.condition
      if ($cond -eq "service_started") { Ok "grafana depends_on prometheus = service_started" }
      else { Bad "grafana depends_on prometheus condition is '$cond' (must be service_started)" }
    } else { Wrn "grafana service not found" }
  } catch { Wrn "docker compose config --format json failed: $($_.Exception.Message)" }
} else { Bad "docker-compose.yml not found - run from repo root" }

# ---------------------------------------------------------------- B. containers
Hdr "B. Containers"
try {
  $ps = docker compose ps --format "{{.Service}}|{{.State}}|{{.Health}}" 2>$null
  $wr = @($ps | Where-Object { $_ -like "worker|*" -and $_ -like "*running*" }).Count
  if ($wr -eq $Workers) { Ok "$wr workers running" } else { Bad "$wr workers running (expected $Workers)" }
  foreach ($l in $ps) {
    $p = $l -split "\|"
    if ($p[1] -ne "running") { Bad "$($p[0]) state=$($p[1])" }
    elseif ($p[2] -eq "unhealthy") {
      Bad "$($p[0]) unhealthy"
      $cid = docker compose ps -q $p[0] | Select-Object -First 1
      $hl = (docker inspect --format "{{range .State.Health.Log}}{{.Output}} {{end}}" $cid 2>$null) | Out-String
      if ($hl.Length -gt 400) { $hl = $hl.Substring($hl.Length - 400) }
      Write-Host "       health log: $($hl.Trim())" -ForegroundColor DarkYellow
    }
  }
} catch { Bad "docker compose ps failed" }

# ---------------------------------------------------------------- C. Prometheus targets
Hdr "C. Prometheus targets"
try {
  $t = Invoke-RestMethod "$Prom/api/v1/targets" -TimeoutSec 15
  $groups = $t.data.activeTargets | Group-Object { $_.labels.job }
  foreach ($g in $groups) {
    $up = @($g.Group | Where-Object { $_.health -eq "up" }).Count
    $tot = @($g.Group).Count
    if ($up -eq $tot) { Ok "job=$($g.Name): $up/$tot up" } else { Bad "job=$($g.Name): $up/$tot up" }
    if ($g.Name -eq "worker" -and $tot -ne $Workers) { Bad "worker job has $tot targets, expected $Workers (check dns_sd_configs, port 8001)" }
  }
} catch { Bad "Prometheus not reachable at $Prom : $($_.Exception.Message)" }

# ---------------------------------------------------------------- D. Dashboard panels
Hdr "D. Dashboard JSON -> every panel query"
$allNames = @()
try { $allNames = @((Invoke-RestMethod "$Prom/api/v1/label/__name__/values").data) } catch { Bad "cannot list metric names" }
$dsRefs = @()
if (Test-Path $Dash) {
  try {
    $d = Get-Content $Dash -Raw | ConvertFrom-Json
    if ($d.dashboard) { $d = $d.dashboard }
    $panels = @(Get-Panels $d.panels) | Where-Object { $_.targets }
    Ok "dashboard JSON valid: '$($d.title)', $(@($panels).Count) query panels"
    foreach ($p in $panels) {
      if ($p.datasource) { if ($p.datasource -is [string]) { $dsRefs += $p.datasource } else { $dsRefs += [string]$p.datasource.uid } }
      foreach ($tg in @($p.targets)) {
        if ($tg.datasource -and ($tg.datasource -isnot [string])) { $dsRefs += [string]$tg.datasource.uid }
        $e = [string]$tg.expr
        if (-not $e) { continue }
        $q = $e -replace '\$__rate_interval', '2m' -replace '\$__interval', '1m' -replace '\$\{__interval\}', '1m'
        $missing = @(Get-MetricTokens $q | Where-Object { $allNames -notcontains $_ })
        $r = PQ $q
        if (-not $r.ok) { Bad "[$($p.title)] query error: $($r.err)  expr: $e" }
        elseif ($missing.Count -gt 0) { Bad "[$($p.title)] metric not in Prometheus: $($missing -join ', ')  expr: $e" }
        elseif ($r.n -eq 0) { Wrn "[$($p.title)] no series (metric exists, maybe no events yet)  expr: $e" }
        elseif ($r.val -match "NaN") { Wrn "[$($p.title)] value is NaN (rate window has no samples; widen to [10m])  expr: $e" }
        else { Ok "[$($p.title)] data OK (value: $($r.val))  expr: $e" }
      }
    }
  } catch { Bad "dashboard JSON invalid: $($_.Exception.Message)" }
} else { Bad "dashboard file not found: $Dash" }

# ---------------------------------------------------------------- E. Alert rules
Hdr "E. Prometheus alert rules"
try {
  $rr = Invoke-RestMethod "$Prom/api/v1/rules" -TimeoutSec 15
  $alerts = @()
  foreach ($g in $rr.data.groups) { foreach ($r in $g.rules) { if ($r.type -eq "alerting") { $alerts += $r } } }
  if ($alerts.Count -ge 3) { Ok "$($alerts.Count) alerting rules loaded" } else { Bad "only $($alerts.Count) alerting rules loaded (expected 3) - check rule_files + volume mount" }
  foreach ($a in $alerts) {
    $line = "$($a.name) | health=$($a.health) | state=$($a.state) | expr: $($a.query)"
    if ($a.health -ne "ok") { Bad $line }
    elseif ($a.query -match "batches_queue_depth") { Bad "$($a.name) uses INVENTED metric batches_queue_depth" }
    else {
      $r = PQ $a.query
      if ($r.ok) { Ok $line } else { Bad "$($a.name) expr does not evaluate: $($r.err)" }
    }
  }
  if (-not ($alerts | Where-Object { $_.query -match "rabbitmq_queue_messages_ready" })) { Bad "no alert uses rabbitmq_queue_messages_ready (queue depth > 100 for 3m)" } else { Ok "queue-depth alert uses rabbitmq_queue_messages_ready" }
  if (-not ($alerts | Where-Object { $_.query -match "worker" -and $_.query -match "up" })) { Bad "no 'no workers up' alert found" } else { Ok "workers-up alert present" }
  if (-not ($alerts | Where-Object { $_.query -match "dead|dlq|dlx" })) { Wrn "no dead-letter alert detected by name - check manually" } else { Ok "dead-letter alert present" }
} catch { Bad "cannot read rules API: $($_.Exception.Message)" }
$hit = Get-ChildItem monitoring -Recurse -Include *.yml, *.yaml -ErrorAction SilentlyContinue | Select-String "batches_queue_depth"
if ($hit) { Bad "batches_queue_depth still in: $($hit.Path -join ', ')" } else { Ok "no batches_queue_depth in monitoring/ files" }

# ---------------------------------------------------------------- F. Grafana API
Hdr "F. Grafana"
try {
  $h = Invoke-RestMethod "$Grafana/api/health" -TimeoutSec 15
  if ($h.database -eq "ok") { Ok "Grafana healthy (v$($h.version))" } else { Bad "Grafana health: $($h | ConvertTo-Json -Compress)" }
  if (-not $PSBoundParameters.ContainsKey("GrafPass") -and (Test-Path ".env")) {
    $m = Select-String -Path ".env" -Pattern '^(GF_SECURITY_ADMIN_PASSWORD|GRAFANA_ADMIN_PASSWORD|GRAFANA_PASSWORD)=(.+)$' | Select-Object -First 1
    if ($m) { $GrafPass = $m.Matches[0].Groups[2].Value.Trim('"'); Write-Host "       (Grafana password read from .env)" -ForegroundColor DarkGray }
  }
  $b = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("${GrafUser}:${GrafPass}"))
  $hd = @{ Authorization = "Basic $b" }
  $ds = @(Invoke-RestMethod "$Grafana/api/datasources" -Headers $hd -TimeoutSec 15)
  $pd = $ds | Where-Object { $_.type -eq "prometheus" } | Select-Object -First 1
  if ($pd) {
    Ok "Prometheus datasource: name=$($pd.name) uid=$($pd.uid) url=$($pd.url)"
    try {
      $dh = Invoke-RestMethod "$Grafana/api/datasources/uid/$($pd.uid)/health" -Headers $hd -TimeoutSec 20
      if ($dh.status -eq "OK") { Ok "datasource health OK" } else { Bad "datasource health: $($dh.message)" }
    } catch { Wrn "datasource health call failed: $($_.Exception.Message)" }
    foreach ($ref in ($dsRefs | Select-Object -Unique)) {
      if ($ref -eq $pd.uid -or $ref -eq $pd.name) { Ok "panel datasource ref '$ref' matches" }
      elseif ($ref -match '^\$') { Wrn "panel uses variable datasource '$ref'" }
      else { Bad "panel datasource uid '$ref' != provisioned uid '$($pd.uid)'  -> panels will show No data" }
    }
  } else { Bad "no Prometheus datasource in Grafana" }
  $sr = @(Invoke-RestMethod "$Grafana/api/search?query=smog" -Headers $hd -TimeoutSec 15)
  if ($sr.Count -ge 1) { Ok "dashboard in Grafana: '$($sr[0].title)' -> $Grafana$($sr[0].url)" } else { Bad "dashboard not provisioned (check provisioning yml + volume mount)" }
} catch { Bad "Grafana check failed (wrong user/pass? use -GrafPass): $($_.Exception.Message)" }

# ---------------------------------------------------------------- summary
Hdr "SUMMARY"
Write-Host "PASS=$($script:pass)  WARN=$($script:warn)  FAIL=$($script:fail)" -ForegroundColor White
if ($script:fail -eq 0) { Write-Host "ALL GOOD" -ForegroundColor Green; exit 0 } else { Write-Host "Fix the [FAIL] lines above, then re-run." -ForegroundColor Red; exit 1 }
