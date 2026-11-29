#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <node_api.h>
#include <io.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#pragma comment(lib, "Advapi32.lib")

namespace {

int gLastFailureReason = 0;

class ScopedHandle {
 public:
  explicit ScopedHandle(HANDLE value = INVALID_HANDLE_VALUE) : value_(value) {}
  ~ScopedHandle() {
    if (value_ != INVALID_HANDLE_VALUE && value_ != nullptr) CloseHandle(value_);
  }
  ScopedHandle(const ScopedHandle&) = delete;
  ScopedHandle& operator=(const ScopedHandle&) = delete;
  ScopedHandle(ScopedHandle&& other) noexcept : value_(other.value_) {
    other.value_ = INVALID_HANDLE_VALUE;
  }
  ScopedHandle& operator=(ScopedHandle&& other) noexcept {
    if (this != &other) {
      if (value_ != INVALID_HANDLE_VALUE && value_ != nullptr) CloseHandle(value_);
      value_ = other.value_;
      other.value_ = INVALID_HANDLE_VALUE;
    }
    return *this;
  }
  HANDLE get() const { return value_; }
  bool valid() const { return value_ != INVALID_HANDLE_VALUE && value_ != nullptr; }

 private:
  HANDLE value_;
};

bool ReadUtf8(napi_env env, napi_value value, std::wstring* output) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;

  size_t bytes = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &bytes) != napi_ok ||
      bytes == 0 || bytes > 32767) return false;

  std::vector<char> utf8(bytes + 1, '\0');
  if (napi_get_value_string_utf8(env, value, utf8.data(), utf8.size(), &bytes) != napi_ok) {
    return false;
  }
  const int required = MultiByteToWideChar(
      CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), -1, nullptr, 0);
  if (required <= 1 || required > 32768) return false;

  std::vector<wchar_t> wide(static_cast<size_t>(required), L'\0');
  if (MultiByteToWideChar(
          CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), -1,
          wide.data(), required) != required) return false;
  output->assign(wide.data());
  return true;
}

std::wstring FullPath(const std::wstring& input) {
  std::vector<wchar_t> buffer(32768, L'\0');
  const DWORD count = GetFullPathNameW(
      input.c_str(), static_cast<DWORD>(buffer.size()), buffer.data(), nullptr);
  if (count == 0 || count >= buffer.size()) return {};
  std::wstring result(buffer.data(), count);
  std::replace(result.begin(), result.end(), L'/', L'\\');
  while (result.size() > 3 && result.back() == L'\\') result.pop_back();
  return result;
}
bool IsLocalDrivePath(const std::wstring& value) {
  return value.size() >= 3 &&
      ((value[0] >= L'A' && value[0] <= L'Z') ||
       (value[0] >= L'a' && value[0] <= L'z')) &&
      value[1] == L':' && value[2] == L'\\' &&
      value.rfind(L"\\\\", 0) != 0;
}

bool EqualPath(const std::wstring& left, const std::wstring& right) {
  return CompareStringOrdinal(
      left.c_str(), static_cast<int>(left.size()),
      right.c_str(), static_cast<int>(right.size()), TRUE) == CSTR_EQUAL;
}

bool IsWithin(const std::wstring& root, const std::wstring& candidate) {
  if (EqualPath(root, candidate)) return true;
  if (candidate.size() <= root.size()) return false;
  if (CompareStringOrdinal(
          root.c_str(), static_cast<int>(root.size()),
          candidate.c_str(), static_cast<int>(root.size()), TRUE) != CSTR_EQUAL) {
    return false;
  }
  return candidate[root.size()] == L'\\';
}

std::vector<std::wstring> PathPrefixes(const std::wstring& value) {
  std::vector<std::wstring> result;
  if (!IsLocalDrivePath(value)) return result;

  std::wstring current = value.substr(0, 3);
  result.push_back(current);
  size_t position = 3;
  while (position < value.size()) {
    while (position < value.size() && value[position] == L'\\') ++position;
    if (position >= value.size()) break;
    const size_t end = value.find(L'\\', position);
    const size_t next = end == std::wstring::npos ? value.size() : end;
    current += value.substr(position, next - position);
    result.push_back(current);
    position = next + 1;
  }
  return result;
}

bool GetTagInfo(HANDLE handle, FILE_ATTRIBUTE_TAG_INFO* tag) {
  return GetFileInformationByHandleEx(
      handle, FileAttributeTagInfo, tag, sizeof(*tag)) != FALSE;
}

bool GetFileId(HANDLE handle, FILE_ID_INFO* info) {
  return GetFileInformationByHandleEx(
      handle, FileIdInfo, info, sizeof(*info)) != FALSE;
}

bool SameFileId(HANDLE left, HANDLE right) {
  FILE_ID_INFO a{};
  FILE_ID_INFO b{};
  if (!GetFileId(left, &a) || !GetFileId(right, &b)) return false;
  return a.VolumeSerialNumber == b.VolumeSerialNumber &&
      std::memcmp(a.FileId.Identifier, b.FileId.Identifier, sizeof(a.FileId.Identifier)) == 0;
}

std::wstring HandleFinalPath(HANDLE handle) {
  std::vector<wchar_t> buffer(32768, L'\0');
  const DWORD count = GetFinalPathNameByHandleW(
      handle, buffer.data(), static_cast<DWORD>(buffer.size()),
      FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (count == 0 || count >= buffer.size()) return {};

  std::wstring finalPath(buffer.data(), count);
  if (finalPath.rfind(L"\\\\?\\UNC\\", 0) == 0) return {};
  if (finalPath.rfind(L"\\\\?\\", 0) == 0) finalPath.erase(0, 4);
  std::replace(finalPath.begin(), finalPath.end(), L'/', L'\\');
  while (finalPath.size() > 3 && finalPath.back() == L'\\') finalPath.pop_back();
  return IsLocalDrivePath(finalPath) ? finalPath : std::wstring{};
}

bool HandlePathIsWithin(HANDLE handle, const std::wstring& root) {
  const std::wstring finalPath = HandleFinalPath(handle);
  return !finalPath.empty() && IsWithin(root, finalPath);
}
bool IsTrustedOwner(PSID sid, PSID currentUser) {
  return sid != nullptr && IsValidSid(sid) &&
      (EqualSid(sid, currentUser) ||
       IsWellKnownSid(sid, WinLocalSystemSid) ||
       IsWellKnownSid(sid, WinBuiltinAdministratorsSid));
}

bool IsSidString(PSID sid, const wchar_t* sidText) {
  PSID expected = nullptr;
  if (sid == nullptr || !IsValidSid(sid) ||
      !ConvertStringSidToSidW(sidText, &expected)) return false;
  const bool matches = EqualSid(sid, expected) != FALSE;
  LocalFree(expected);
  return matches;
}

bool IsTrustedWriteAce(PSID sid, PSID currentUser) {
  if (IsTrustedOwner(sid, currentUser)) return true;
  if (sid == nullptr || !IsValidSid(sid)) return false;
  // CREATOR OWNER and OWNER RIGHTS apply to the already-validated owner.
  return IsWellKnownSid(sid, WinCreatorOwnerSid) ||
      IsSidString(sid, L"S-1-3-4");
}

bool GetCurrentUserSid(std::vector<BYTE>* storage, PSID* sid) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) return false;
  ScopedHandle token(rawToken);

  DWORD needed = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &needed);
  if (needed == 0 || needed > 65536) return false;
  storage->resize(needed);
  if (!GetTokenInformation(
          token.get(), TokenUser, storage->data(), needed, &needed)) return false;
  TOKEN_USER* user = reinterpret_cast<TOKEN_USER*>(storage->data());
  if (user->User.Sid == nullptr || !IsValidSid(user->User.Sid)) return false;
  *sid = user->User.Sid;
  return true;
}

constexpr DWORD kUntrustedWriteRights =
    GENERIC_WRITE | GENERIC_ALL |
    FILE_WRITE_DATA | FILE_APPEND_DATA |
    FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
    DELETE | WRITE_DAC | WRITE_OWNER | FILE_DELETE_CHILD;

bool CheckAcl(HANDLE handle, PSID currentUser) {
  PSID owner = nullptr;
  PACL dacl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;

  const DWORD status = GetSecurityInfo(
      handle, SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &descriptor);
  if (status != ERROR_SUCCESS || descriptor == nullptr) {
    if (descriptor != nullptr) LocalFree(descriptor);
    return false;
  }

  bool safe = false;
  BOOL daclPresent = FALSE;
  BOOL daclDefaulted = FALSE;
  if (IsValidSecurityDescriptor(descriptor) &&
      owner != nullptr && IsTrustedOwner(owner, currentUser) &&
      GetSecurityDescriptorDacl(descriptor, &daclPresent, &dacl, &daclDefaulted) &&
      daclPresent && dacl != nullptr && IsValidAcl(dacl)) {
    safe = true;
    for (DWORD index = 0; index < dacl->AceCount; ++index) {
      LPVOID rawAce = nullptr;
      if (!GetAce(dacl, index, &rawAce) || rawAce == nullptr) {
        safe = false;
        break;
      }
      ACE_HEADER* header = reinterpret_cast<ACE_HEADER*>(rawAce);
      if (header->AceType == ACCESS_DENIED_ACE_TYPE) {
        if (header->AceSize < sizeof(ACCESS_DENIED_ACE)) safe = false;
        if (!safe) break;
        continue;
      }
      if (header->AceType != ACCESS_ALLOWED_ACE_TYPE ||
          header->AceSize < sizeof(ACCESS_ALLOWED_ACE)) {
        // Unknown/callback/object ACE semantics are not guessed.
        safe = false;
        break;
      }

      ACCESS_ALLOWED_ACE* ace = reinterpret_cast<ACCESS_ALLOWED_ACE*>(rawAce);
      PSID trustee = reinterpret_cast<PSID>(&ace->SidStart);
      const DWORD sidOffset = static_cast<DWORD>(offsetof(ACCESS_ALLOWED_ACE, SidStart));
      if (header->AceSize < sidOffset ||
          !IsValidSid(trustee) ||
          GetLengthSid(trustee) > header->AceSize - sidOffset) {
        safe = false;
        break;
      }
      if ((ace->Mask & kUntrustedWriteRights) != 0 &&
          !IsTrustedWriteAce(trustee, currentUser)) {
        safe = false;
        break;
      }
    }
  }

  LocalFree(descriptor);
  return safe;
}

ScopedHandle OpenPathComponent(
    const std::wstring& value,
    bool requireAclAccess) {
  const DWORD desiredAccess =
      FILE_READ_ATTRIBUTES | (requireAclAccess ? READ_CONTROL : 0);
  HANDLE handle = CreateFileW(
      value.c_str(),
      desiredAccess,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
      nullptr);
  return ScopedHandle(handle);
}

bool Verify(
    const std::wstring& rawPath,
    const std::wstring& rawRoot,
    const std::wstring& kind,
    int fd) {
  gLastFailureReason = 0;
  const auto fail = [](int reason) { gLastFailureReason = reason; return false; };
  if (kind != L"file" && kind != L"directory") return fail(2);

  const std::wstring rootPath = FullPath(rawRoot);
  const std::wstring targetPath = FullPath(rawPath);
  if (!IsLocalDrivePath(rootPath) || rootPath.size() <= 3 ||
      !IsLocalDrivePath(targetPath) ||
      !EqualPath(rootPath.substr(0, 2), targetPath.substr(0, 2))) {
    return fail(3);
  }

  std::vector<BYTE> userStorage;
  PSID currentUser = nullptr;
  if (!GetCurrentUserSid(&userStorage, &currentUser)) return fail(4);

  // First open and validate the configured root itself. The canonical
  // comparison path comes from this handle, not from GetLongPathNameW,
  // which could resolve a junction and hide the reparse point being checked.
  const std::vector<std::wstring> rootPrefixes = PathPrefixes(rootPath);
  if (rootPrefixes.empty()) return fail(5);

  ScopedHandle rootHandle;
  for (size_t index = 0; index < rootPrefixes.size(); ++index) {
    const bool isRootObject = index + 1 == rootPrefixes.size();
    ScopedHandle handle = OpenPathComponent(rootPrefixes[index], isRootObject);
    if (!handle.valid()) return fail(6);

    FILE_ATTRIBUTE_TAG_INFO tag{};
    if (!GetTagInfo(handle.get(), &tag) ||
        (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
        (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
      return fail(7);
    }

    if (isRootObject) {
      if (!CheckAcl(handle.get(), currentUser)) return fail(8);
      HANDLE duplicate = INVALID_HANDLE_VALUE;
      if (!DuplicateHandle(
              GetCurrentProcess(), handle.get(), GetCurrentProcess(),
              &duplicate, 0, FALSE, DUPLICATE_SAME_ACCESS)) return fail(9);
      rootHandle = ScopedHandle(duplicate);
    }
  }

  if (!rootHandle.valid()) return fail(10);
  const std::wstring rootFinalPath = HandleFinalPath(rootHandle.get());
  if (rootFinalPath.empty()) return fail(11);

  const std::vector<std::wstring> targetPrefixes = PathPrefixes(targetPath);
  if (targetPrefixes.empty()) return fail(12);

  ScopedHandle finalPathHandle;
  for (size_t index = 0; index < targetPrefixes.size(); ++index) {
    // The configured path is host-pinned and target paths are derived from it.
    // Ancestors above that root need metadata access only; objects at or
    // below the root also require READ_CONTROL for the DACL policy check.
    const bool insideConfiguredRoot = IsWithin(rootPath, targetPrefixes[index]);
    ScopedHandle handle = OpenPathComponent(
        targetPrefixes[index], insideConfiguredRoot);
    if (!handle.valid()) return fail(13);

    FILE_ATTRIBUTE_TAG_INFO tag{};
    if (!GetTagInfo(handle.get(), &tag) ||
        (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      return fail(14);
    }

    const bool isFinal = index + 1 == targetPrefixes.size();
    const bool isDirectory = (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if ((!isFinal && !isDirectory) ||
        (isFinal && ((kind == L"directory") != isDirectory))) {
      return fail(15);
    }

    // Every object whose handle path is under the pinned root must satisfy
    // the ACL policy. Ancestors above the root are checked for reparse points
    // but do not inherit the Agent-root ACL policy.
    if (HandlePathIsWithin(handle.get(), rootFinalPath) &&
        !CheckAcl(handle.get(), currentUser)) {
      return fail(16);
    }

    if (isFinal) {
      HANDLE duplicate = INVALID_HANDLE_VALUE;
      if (!DuplicateHandle(
              GetCurrentProcess(), handle.get(), GetCurrentProcess(),
              &duplicate, 0, FALSE, DUPLICATE_SAME_ACCESS)) return fail(17);
      finalPathHandle = ScopedHandle(duplicate);
    }
  }

  if (!finalPathHandle.valid() ||
      !HandlePathIsWithin(finalPathHandle.get(), rootFinalPath)) {
    return fail(18);
  }

  if (fd >= 0) {
    const intptr_t rawHandle = _get_osfhandle(fd);
    if (rawHandle == -1) return fail(19);
    HANDLE nodeHandle = reinterpret_cast<HANDLE>(rawHandle);

    FILE_ATTRIBUTE_TAG_INFO nodeTag{};
    if (!GetTagInfo(nodeHandle, &nodeTag) ||
        (nodeTag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      return fail(20);
    }
    const bool nodeIsDirectory =
        (nodeTag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (nodeIsDirectory || kind != L"file" ||
        !CheckAcl(nodeHandle, currentUser) ||
        !HandlePathIsWithin(nodeHandle, rootFinalPath) ||
        !SameFileId(finalPathHandle.get(), nodeHandle)) {
      return fail(21);
    }
  }

  return true;
}
napi_value VerifyPathSecurity(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  size_t argc = 4;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc != 4) {
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }

  std::wstring target;
  std::wstring root;
  std::wstring kind;
  if (!ReadUtf8(env, argv[0], &target) ||
      !ReadUtf8(env, argv[1], &root) ||
      !ReadUtf8(env, argv[2], &kind)) {
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }

  int32_t fd = -1;
  napi_valuetype fdType;
  if (napi_typeof(env, argv[3], &fdType) != napi_ok) {
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }
  if (fdType != napi_null && fdType != napi_undefined) {
    if (napi_get_value_int32(env, argv[3], &fd) != napi_ok || fd < 0) {
      napi_value result;
      napi_get_boolean(env, false, &result);
      return result;
    }
  }

  const bool verified = Verify(target, root, kind, fd);
  napi_value result;
  napi_get_boolean(env, verified, &result);
  return result;
}

napi_value GetLastFailureReason(napi_env env, napi_callback_info) {
  napi_value result;
  napi_create_int32(env, gLastFailureReason, &result);
  return result;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      {"verifyPathSecurity", nullptr, VerifyPathSecurity, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"getLastFailureReason", nullptr, GetLastFailureReason, nullptr, nullptr, nullptr,
       napi_default, nullptr}
  };
  napi_define_properties(
      env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
