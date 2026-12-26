# Local Windows counters for two already running clients. No app data or network requests.
param([ValidateRange(10,300)][int]$Seconds=60)
$ErrorActionPreference='Stop'
function Get-ClientTree {
    $apps=@(Get-CimInstance Win32_Process -Filter "Name='Mortcord.exe' OR Name='Discord.exe' OR Name='msedgewebview2.exe'" -Property Name,ProcessId,ParentProcessId)
    foreach($name in 'Mortcord','Discord') {
        $family=@($apps | Where-Object { $_.Name -eq "$name.exe" })
        $roots=@($family | Where-Object { $_.ParentProcessId -notin $family.ProcessId })
        if($roots.Count -ne 1) {throw "Expected one running $name desktop client"}
        $root=Get-Process -Id $roots[0].ProcessId
        $ids=@($root.Id)
        if($name -eq 'Mortcord') { $family+=@($apps | Where-Object Name -eq 'msedgewebview2.exe') }
        do {
            $more=@($family | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids })
            if($more.Count) { $ids+=@($more.ProcessId) }
        } while($more.Count)
        [pscustomobject]@{Name=$name;Version=$root.FileVersion;IDs=@($ids | Sort-Object);Window=[bool]$root.MainWindowHandle}
    }
}
$clients=@(Get-ClientTree)
$filter=($clients.IDs | ForEach-Object {"IDProcess=$_"}) -join ' OR '
$clock=[Diagnostics.Stopwatch]::StartNew()
$samples=do {
    $records=@(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter $filter -Property IDProcess,WorkingSetPrivate,PercentProcessorTime,Timestamp_Sys100NS)
    foreach($client in $clients) {
        $rows=@($records | Where-Object { $_.IDProcess -in $client.IDs })
        if($rows.Count -ne $client.IDs.Count) {throw 'Process tree changed, run again'}
        [pscustomobject]@{
            Name=$client.Name
            PrivateMiB=($rows | Measure-Object WorkingSetPrivate -Sum).Sum / 1MB
            CPU=($rows | Measure-Object PercentProcessorTime -Sum).Sum
            Time=$rows[0].Timestamp_Sys100NS
        }
    }
    if($clock.Elapsed.TotalSeconds -ge $Seconds) {break}
    Start-Sleep -Milliseconds 1000
} while($true)
$end=@(Get-ClientTree)
foreach($client in $clients) {
    $last=$end | Where-Object Name -eq $client.Name
    if(Compare-Object $client.IDs $last.IDs) {throw 'Process tree changed, run again'}
    $set=@($samples | Where-Object Name -eq $client.Name)
    $memory=$set | Measure-Object PrivateMiB -Average -Minimum -Maximum
    $elapsed=$set[-1].Time-$set[0].Time
    if($elapsed -le 0) {throw 'No counter interval'}
    [pscustomobject]@{
        Name=$client.Name
        Version=$client.Version
        Processes=$client.IDs.Count
        WindowStart=$client.Window
        WindowEnd=$last.Window
        Seconds=[math]::Round($elapsed/1e7,1)
        Samples=$set.Count
        MeanPrivateMiB=[math]::Round($memory.Average,1)
        MinPrivateMiB=[math]::Round($memory.Minimum,1)
        MaxPrivateMiB=[math]::Round($memory.Maximum,1)
        CpuMsPerSecond=[math]::Round(1000*($set[-1].CPU-$set[0].CPU)/$elapsed,2)
    }
}
