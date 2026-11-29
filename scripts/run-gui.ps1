[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$toolsRoot = Join-Path $repoRoot ".tools"
$node = Join-Path $toolsRoot "node\node.exe"
$npm = Join-Path $toolsRoot "node\npm.cmd"
$cargoHome = Join-Path $toolsRoot "cargo"
$rustupHome = Join-Path $toolsRoot "rustup"
$cargo = Join-Path $cargoHome "bin\cargo.exe"
$llvmRoot = Join-Path $toolsRoot "llvm-mingw-20261117-msvcrt-x86_64"
$llvmBin = Join-Path $llvmRoot "bin"
$llvmLib = Join-Path $llvmRoot "x86_64-w64-mingw32\lib"
$llvmRuntimeLib = Join-Path $llvmRoot "lib\clang\23\lib\windows"
$clang = Join-Path $llvmBin "x86_64-w64-mingw32-clang.exe"
$guiDir = Join-Path $repoRoot "gui"
$tauriCli = Join-Path $guiDir "node_modules\@tauri-apps\cli\tauri.js"

foreach ($required in @($node, $npm, $cargo, $clang, $llvmLib, $llvmRuntimeLib)) {
  if (-not (Test-Path -LiteralPath $required)) {
    throw "Missing local development tool: $required"
  }
}

# Keep the portable toolchain local to this checkout; no global PATH or
# administrator privileges are required. Rust's `windows-gnu` standard library
# links against msvcrt, so use LLVM-MinGW's *MSVCRT* distribution throughout.
# Its LLD linker also handles WebView2's large export table, which GNU ld does
# not. Do not replace this with the UCRT LLVM-MinGW or WinLibs GCC installs:
# they use a different C runtime.
$env:CARGO_HOME = $cargoHome
$env:RUSTUP_HOME = $rustupHome
$env:CARGO_TARGET_DIR = Join-Path $toolsRoot "target"
# Tauri 2.6's build helper assumes Cargo's pre-1.100 build-output layout.
# Keep a compatible user-local toolchain rather than changing system Rust.
$env:RUSTUP_TOOLCHAIN = "1.91.1-x86_64-pc-windows-gnu"
$env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = $clang
$env:CC_x86_64_pc_windows_gnu = $clang
$env:AR_x86_64_pc_windows_gnu = Join-Path $llvmBin "x86_64-w64-mingw32-ar.exe"
$env:WINDRES = Join-Path $llvmBin "x86_64-w64-mingw32-windres.exe"
# Tauri's embed-resource dependency consults RC_<target>, rather than
# WINDRES, for cross/MinGW builds.
$env:RC_x86_64_pc_windows_gnu = $env:WINDRES
# Rust's GNU target names the GCC support archives even when the linker is
# LLVM. Provide local aliases to LLVM's equivalent compiler-rt and unwinder
# archives, beside the matching MSVCRT libraries.
$gccCompat = Join-Path $llvmLib "libgcc.a"
$gccEhCompat = Join-Path $llvmLib "libgcc_eh.a"
if (-not (Test-Path -LiteralPath $gccCompat)) {
  Copy-Item (Join-Path $llvmRuntimeLib "libclang_rt.builtins-x86_64.a") $gccCompat
}
if (-not (Test-Path -LiteralPath $gccEhCompat)) {
  Copy-Item (Join-Path $llvmLib "libunwind.a") $gccEhCompat
}
$env:RUSTFLAGS = "-C link-arg=-fuse-ld=lld -C link-arg=-L$llvmLib -C link-arg=-L$llvmRuntimeLib"
$env:PATH = "$llvmBin;$toolsRoot\node;$cargoHome\bin;$env:PATH"

if (-not (Test-Path -LiteralPath $tauriCli)) {
  & $npm --prefix $guiDir ci
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
}

& $node $tauriCli dev
exit $LASTEXITCODE
