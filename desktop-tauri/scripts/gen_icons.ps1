Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$iconsDir = Join-Path $root "desktop-tauri\src-tauri\icons"

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-WorkflowIcon([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($size * 0.05)
    $inner = [float]($size - 2 * $pad)
    $rad = [float]($size * 0.24)
    $path = New-RoundedRectPath $pad $pad $inner $inner $rad

    # Deep Obsidian-Indigo gradient squircle (high contrast on both light & dark Windows tray/taskbar)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF($pad, $pad)),
        (New-Object System.Drawing.PointF($size - $pad, $size - $pad)),
        [System.Drawing.Color]::FromArgb(255, 15, 23, 42),
        [System.Drawing.Color]::FromArgb(255, 30, 41, 68)
    )
    $g.FillPath($bgBrush, $path)

    # Subtle top-edge luminous border
    $borderW = [Math]::Max(1.0, [float]($size * 0.02))
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(72, 148, 163, 184), $borderW)
    $g.DrawPath($borderPen, $path)

    # Geometric Workflow "W" Node-Graph Mark
    $pts = @(
        (New-Object System.Drawing.PointF([float]($size * 0.23), [float]($size * 0.33))),
        (New-Object System.Drawing.PointF([float]($size * 0.35), [float]($size * 0.68))),
        (New-Object System.Drawing.PointF([float]($size * 0.50), [float]($size * 0.43))),
        (New-Object System.Drawing.PointF([float]($size * 0.65), [float]($size * 0.68))),
        (New-Object System.Drawing.PointF([float]($size * 0.77), [float]($size * 0.33)))
    )

    $lineW = [Math]::Max(2.2, [float]($size * 0.092))
    $whitePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 248, 250, 252), $lineW)
    $whitePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $whitePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $whitePen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    $bluePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 96, 165, 250), $lineW)
    $bluePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $bluePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $bluePen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    $g.DrawLines($whitePen, [System.Drawing.PointF[]]@($pts[0], $pts[1], $pts[2]))
    $g.DrawLines($bluePen, [System.Drawing.PointF[]]@($pts[2], $pts[3], $pts[4]))

    # Signature accent spark node at top-right
    $nodeR = [Math]::Max(1.8, [float]($size * 0.072))
    $accentBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 56, 189, 248))
    $g.FillEllipse($accentBrush, $pts[4].X - $nodeR, $pts[4].Y - $nodeR, $nodeR * 2, $nodeR * 2)
    $coreR = $nodeR * 0.44
    $coreBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 240, 249, 255))
    $g.FillEllipse($coreBrush, $pts[4].X - $coreR, $pts[4].Y - $coreR, $coreR * 2, $coreR * 2)

    $g.Dispose()
    $bgBrush.Dispose()
    $borderPen.Dispose()
    $whitePen.Dispose()
    $bluePen.Dispose()
    $accentBrush.Dispose()
    $coreBrush.Dispose()
    $path.Dispose()
    return $bmp
}

$targets = @{
    (Join-Path $iconsDir "32x32.png") = 32
    (Join-Path $iconsDir "64x64.png") = 64
    (Join-Path $iconsDir "128x128.png") = 128
    (Join-Path $iconsDir "128x128@2x.png") = 256
    (Join-Path $iconsDir "icon.png") = 512
    (Join-Path $iconsDir "StoreLogo.png") = 50
    (Join-Path $iconsDir "Square30x30Logo.png") = 30
    (Join-Path $iconsDir "Square44x44Logo.png") = 44
    (Join-Path $iconsDir "Square71x71Logo.png") = 71
    (Join-Path $iconsDir "Square89x89Logo.png") = 89
    (Join-Path $iconsDir "Square107x107Logo.png") = 107
    (Join-Path $iconsDir "Square142x142Logo.png") = 142
    (Join-Path $iconsDir "Square150x150Logo.png") = 150
    (Join-Path $iconsDir "Square284x284Logo.png") = 284
    (Join-Path $iconsDir "Square310x310Logo.png") = 310
    (Join-Path $root "desktop-tauri\app-icon.png") = 512
}

foreach ($kv in $targets.GetEnumerator()) {
    $bmp = Render-WorkflowIcon $kv.Value
    $bmp.Save($kv.Key, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

$icoSizes = @(16, 24, 32, 48, 64, 128, 256)
$pngBytesList = New-Object System.Collections.Generic.List[byte[]]
foreach ($sz in $icoSizes) {
    $b = Render-WorkflowIcon $sz
    $ms = New-Object System.IO.MemoryStream
    $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngBytesList.Add($ms.ToArray())
    $ms.Dispose()
    $b.Dispose()
}

$icoPath = Join-Path $iconsDir "icon.ico"
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$icoSizes.Count)
$offset = 6 + 16 * $icoSizes.Count
for ($i = 0; $i -lt $icoSizes.Count; $i++) {
    $sz = $icoSizes[$i]
    $data = $pngBytesList[$i]
    $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
    $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]32)
    $bw.Write([UInt32]$data.Length)
    $bw.Write([UInt32]$offset)
    $offset += $data.Length
}
for ($i = 0; $i -lt $icoSizes.Count; $i++) {
    $bw.Write($pngBytesList[$i])
}
$bw.Flush()
$bw.Dispose()
$fs.Dispose()
Write-Output "All Orlo PNG & ICO icons generated!"
