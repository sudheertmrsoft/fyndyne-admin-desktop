param([string]$Action = 'bluetooth')
# Windows-only printer queries for the desktop app (printer-host.js). Same output as fyndyne-printer/windows.ps1 for
# these actions, so the admin app reads one shape whether the desktop app or the separate printer service answers.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)

# Bluetooth devices paired with this PC and the outgoing serial (SPP) COM port Windows made for each.
function Get-PairedBluetooth {
  $serial = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.DeviceID -like 'BTHENUM\{00001101-*' -and $_.Name -match '\((COM\d+)\)' } | ForEach-Object {
    $com = ([regex]::Match($_.Name, '\((COM\d+)\)')).Groups[1].Value
    $addr = ([regex]::Match($_.DeviceID, '&([0-9A-F]{12})_C0+$')).Groups[1].Value
    if ($addr -and $addr -ne '000000000000') { [pscustomobject]@{ address = $addr; com = $com } }
  })
  @(Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'BTHENUM\DEV_*' } | ForEach-Object {
    $addr = $_.InstanceId.Substring(12, 12)
    $link = $serial | Where-Object { $_.address -eq $addr } | Select-Object -First 1
    $connected = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName '{83DA6326-97A6-4088-9453-A1923F573B29} 15' -ErrorAction SilentlyContinue).Data -eq $true
    [pscustomobject]@{ name = $_.FriendlyName; address = $addr; connected = $connected; port = $(if ($link) { $link.com } else { $null }); printable = [bool]$link }
  })
}

if ($Action -eq 'bluetooth') { ConvertTo-Json -InputObject @(Get-PairedBluetooth) -Compress; exit }

$request = [Console]::In.ReadToEnd() | ConvertFrom-Json

if ($Action -eq 'bluetooth-print') {
  $device = Get-PairedBluetooth | Where-Object { $_.address -eq $request.address -and $_.printable } | Select-Object -First 1
  if (!$device) { throw 'Bluetooth printer is not paired with this PC or has no serial port. Pair it in Windows Bluetooth settings.' }
  $bytes = [Convert]::FromBase64String($request.data)
  $serialPort = New-Object System.IO.Ports.SerialPort $device.port, 9600, 'None', 8, 'One'
  $serialPort.WriteTimeout = 15000
  try {
    # Opening the port makes Windows connect the printer; give the link a moment before the first byte.
    $serialPort.Open(); Start-Sleep -Milliseconds 800
    for ($i = 0; $i -lt $bytes.Length; $i += 512) {
      $count = [Math]::Min(512, $bytes.Length - $i)
      $serialPort.Write($bytes, $i, $count); Start-Sleep -Milliseconds 30
    }
    Start-Sleep -Milliseconds 800
  } finally { if ($serialPort.IsOpen) { $serialPort.Close() } }
  @{ printerName = $device.name; status = 'queued'; transport = 'bluetooth-serial'; port = $device.port } | ConvertTo-Json -Compress
  exit
}

if ($Action -eq 'capabilities') {
  # Paper sizes, custom forms and default paper exactly as the installed driver reports them (1/100 inch -> mm)
  $printer = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $request.printerName } | Select-Object -First 1
  if (!$printer) { throw 'Printer is unavailable. Check its connection and Windows printer status.' }
  Add-Type -AssemblyName System.Drawing
  $settings = New-Object System.Drawing.Printing.PrinterSettings
  $settings.PrinterName = $printer.Name
  if (!$settings.IsValid) { throw 'The Windows printer is not installed.' }
  function ConvertTo-Paper($size) {
    $name = [string]$size.PaperName
    $height = [double]$size.Height
    # Rolls have no fixed length: a very tall form (15 inches or more) or one named as a roll
    $continuous = ($height -le 0) -or ($height -ge 1500) -or ($name -match 'roll|continuous')
    [pscustomobject]@{
      name = $name
      widthMm = [Math]::Round($size.Width / 100 * 25.4, 1)
      heightMm = [Math]::Round($height / 100 * 25.4, 1)
      kind = $size.Kind.ToString()
      custom = ($size.Kind -eq [System.Drawing.Printing.PaperKind]::Custom)
      continuous = [bool]$continuous
    }
  }
  $papers = @($settings.PaperSizes | ForEach-Object { ConvertTo-Paper $_ })
  $default = $settings.DefaultPageSettings
  $area = $default.PrintableArea
  @{
    name = $printer.Name
    driverName = $printer.DriverName
    port = $printer.PortName
    papers = $papers
    defaultPaper = ConvertTo-Paper $default.PaperSize
    printableWidthMm = [Math]::Round($area.Width / 100 * 25.4, 1)
    hardMarginXmm = [Math]::Round($default.HardMarginX / 100 * 25.4, 1)
  } | ConvertTo-Json -Compress -Depth 4
  exit
}

throw "Unknown action $Action"
