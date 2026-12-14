param([switch]$Check, [switch]$Pending)

# Windows PowerShell 5.1: supply a protected ACL at creation, before writing
# any bytes. Never change permissions on an existing installation.
$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot '..\.env'
if ($Pending) { $path += '.bootstrap.pending' }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($Check) {
    $file = [IO.File]::Open($path, 'Open', 'Read', 'Read')
} else {
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'Allow'
    ))
    $file = [IO.FileStream]::new(
        $path, 'CreateNew', 'FullControl', 'None', 4096, 'None', $acl
    )
}
try {
    $actual = $file.GetAccessControl()
    $sid = [Security.Principal.SecurityIdentifier]
    $rules = $actual.GetAccessRules($true, $true, $sid)
    if (-not $actual.AreAccessRulesProtected -or
        $actual.GetOwner($sid) -ne $user -or
        $rules.Count -ne 1 -or
        $rules[0].IdentityReference -ne $user -or
        $rules[0].AccessControlType -ne 'Allow') {
        throw 'Expected a private file owned by the current Windows user.'
    }
    if (-not $Check) {
        [Console]::OpenStandardInput().CopyTo($file)
        $file.Flush($true)
    }
} finally {
    $file.Dispose()
}
