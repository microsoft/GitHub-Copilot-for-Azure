# Normalize Linux scripts

Before every deployment/redeployment, explicitly select shipped `.sh` files, text executables with a shebang (e.g. `bin/www`), and referenced startup scripts. Exclude binaries and `node_modules`. From the application root, replace the example path below with the selected files; skip only if none exist.

Use Perl in Bash (if available) or .NET in PowerShell; neither requires Node.js. These examples preserve bytes other than line endings and do not replace the file. Stop before packaging if normalization fails.

```bash
perl -e '
  sub read_bytes {
    my ($path) = @_;
    open my $fh, "<:raw", $path or die "$path: $!";
    my $size = -s $fh;
    read($fh, my $data, $size) == $size or die "$path: read failed";
    close $fh or die "$path: $!";
    return $data;
  }
  for my $path (@ARGV) {
    die "$path: not a regular file" unless -f $path;
    my $data = read_bytes($path);
    die "$path: binary file" if $data =~ /\0/;
    if ($data =~ s/\r\n?/\n/g) {
      open my $fh, ">:raw", $path or die "$path: $!";
      print {$fh} $data or die "$path: $!";
      close $fh or die "$path: $!";
    }
    die "$path: verification failed" if read_bytes($path) ne $data;
  }
' -- ./startup.sh || exit 1
```

```powershell
try {
    $encoding = [Text.Encoding]::GetEncoding(28591)
    foreach ($file in @('.\startup.sh')) {
        $path = (Resolve-Path -LiteralPath $file -ErrorAction Stop).ProviderPath
        $text = $encoding.GetString([IO.File]::ReadAllBytes($path))
        if ($text.Contains([char]0)) { throw "$file is binary" }
        $lf = $text.Replace("`r`n", "`n").Replace("`r", "`n")
        if (-not [string]::Equals($lf, $text)) { [IO.File]::WriteAllBytes($path, $encoding.GetBytes($lf)) }
        if (-not [string]::Equals($encoding.GetString([IO.File]::ReadAllBytes($path)), $lf)) {
            throw "LF validation failed: $file"
        }
    }
} catch {
    throw
}
```
