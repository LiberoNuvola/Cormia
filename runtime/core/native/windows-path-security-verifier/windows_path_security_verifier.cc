#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <node_api.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <new>
#include <string>
#include <vector>

#pragma comment(lib, "Advapi32.lib")

namespace {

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
  HANDLE release() {
    HANDLE result = value_;
    value_ = INVALID_HANDLE_VALUE;
    return result;
  }

 private:
  HANDLE value_;
};

struct PinnedRoot {
  HANDLE handle = INVALID_HANDLE_VALUE;
  std::wstring canonicalPath;
  FILE_ID_INFO identity{};
};

void FinalizePinnedRoot(napi_env, void* data, void*) {
  PinnedRoot* root = static_cast<PinnedRoot*>(data);
  if (root != nullptr) {
    if (root->handle != INVALID_HANDLE_VALUE && root->handle != nullptr) {
      CloseHandle(root->handle);
    }
    delete root;
  }
}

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

bool WriteUtf8(napi_env env, const std::wstring& input, napi_value* output) {
  const int required = WideCharToMultiByte(
      CP_UTF8, WC_ERR_INVALID_CHARS, input.c_str(), -1,
      nullptr, 0, nullptr, nullptr);
  if (required <= 1 || required > 32768) return false;

  std::vector<char> utf8(static_cast<size_t>(required), '\0');
  if (WideCharToMultiByte(
          CP_UTF8, WC_ERR_INVALID_CHARS, input.c_str(), -1,
          utf8.data(), required, nullptr, nullptr) != required) return false;
  return napi_create_string_utf8(env, utf8.data(), NAPI_AUTO_LENGTH, output) == napi_ok;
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

std::vector<std::wstring> PathComponentsWithinRoot(
    const std::wstring& root,
    const std::wstring& candidate) {
  std::vector<std::wstring> result;
  if (!IsWithin(root, candidate)) return result;
  result.push_back(root);
  if (EqualPath(root, candidate)) return result;
  if (candidate.size() <= root.size() || candidate[root.size()] != L'\\') return {};

  std::wstring current = root;
  size_t position = root.size() + 1;
  while (position < candidate.size()) {
    const size_t end = candidate.find(L'\\', position);
    const size_t next = end == std::wstring::npos ? candidate.size() : end;
    if (next == position) return {};
    current += L'\\';
    current += candidate.substr(position, next - position);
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

bool SameFileId(const FILE_ID_INFO& left, const FILE_ID_INFO& right) {
  return left.VolumeSerialNumber == right.VolumeSerialNumber &&
      std::memcmp(left.FileId.Identifier, right.FileId.Identifier,
                  sizeof(left.FileId.Identifier)) == 0;
}

bool SameFileId(HANDLE left, HANDLE right) {
  FILE_ID_INFO a{};
  FILE_ID_INFO b{};
  return GetFileId(left, &a) && GetFileId(right, &b) && SameFileId(a, b);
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

bool HandlePathEquals(HANDLE handle, const std::wstring& expectedPath) {
  const std::wstring finalPath = HandleFinalPath(handle);
  return !finalPath.empty() && EqualPath(finalPath, expectedPath);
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
  // CREATOR OWNER and OWNER RIGHTS apply only to the already-validated owner.
  return IsWellKnownSid(sid, WinCreatorOwnerSid) || IsSidString(sid, L"S-1-3-4");
}

bool GetCurrentUserSid(std::vector<BYTE>* storage, PSID* sid) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) return false;
  ScopedHandle token(rawToken);

  DWORD needed = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &needed);
  if (needed == 0 || needed > 65536) return false;
  storage->resize(needed);
  if (!GetTokenInformation(token.get(), TokenUser, storage->data(), needed, &needed)) {
    return false;
  }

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
        // Object, callback and unknown ACE semantics are not guessed.
        safe = false;
        break;
      }

      ACCESS_ALLOWED_ACE* ace = reinterpret_cast<ACCESS_ALLOWED_ACE*>(rawAce);
      const DWORD sidOffset = static_cast<DWORD>(offsetof(ACCESS_ALLOWED_ACE, SidStart));
      if (header->AceSize < sidOffset + 8) {
        safe = false;
        break;
      }
      PSID trustee = reinterpret_cast<PSID>(&ace->SidStart);
      if (!IsValidSid(trustee) ||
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

ScopedHandle OpenPathComponent(const std::wstring& value, DWORD desiredAccess) {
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

ScopedHandle OpenDirectory(const std::wstring& value) {
  return OpenPathComponent(value, READ_CONTROL | FILE_READ_ATTRIBUTES);
}

ScopedHandle OpenRegularFileForRead(const std::wstring& value) {
  return OpenPathComponent(
      value, GENERIC_READ | READ_CONTROL | FILE_READ_ATTRIBUTES);
}

PinnedRoot* GetPinnedRoot(napi_env env, napi_value value) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_external) return nullptr;
  void* data = nullptr;
  if (napi_get_value_external(env, value, &data) != napi_ok || data == nullptr) return nullptr;
  PinnedRoot* root = static_cast<PinnedRoot*>(data);
  return root->handle != INVALID_HANDLE_VALUE && root->handle != nullptr ? root : nullptr;
}

bool RootStillPinned(PinnedRoot* root, PSID currentUser) {
  ScopedHandle pathHandle = OpenDirectory(root->canonicalPath);
  if (!pathHandle.valid()) return false;

  FILE_ATTRIBUTE_TAG_INFO tag{};
  FILE_ID_INFO identity{};
  if (!GetTagInfo(pathHandle.get(), &tag) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      !GetFileId(pathHandle.get(), &identity) ||
      !SameFileId(identity, root->identity) ||
      !SameFileId(pathHandle.get(), root->handle) ||
      !HandlePathEquals(pathHandle.get(), root->canonicalPath) ||
      !CheckAcl(pathHandle.get(), currentUser)) {
    return false;
  }
  return true;
}

bool OpenVerifiedTarget(
    PinnedRoot* root,
    const std::wstring& rawTarget,
    const std::wstring& kind,
    bool forRead,
    PSID currentUser,
    ScopedHandle* finalHandle) {
  if (kind != L"file" && kind != L"directory") return false;

  const std::wstring target = FullPath(rawTarget);
  if (!IsLocalDrivePath(target) || !IsWithin(root->canonicalPath, target)) return false;
  if (!RootStillPinned(root, currentUser)) return false;

  const std::vector<std::wstring> components =
      PathComponentsWithinRoot(root->canonicalPath, target);
  if (components.empty()) return false;

  if (components.size() == 1) {
    if (kind != L"directory" || forRead) return false;
    HANDLE duplicate = INVALID_HANDLE_VALUE;
    if (!DuplicateHandle(
            GetCurrentProcess(), root->handle, GetCurrentProcess(),
            &duplicate, 0, FALSE, DUPLICATE_SAME_ACCESS)) return false;
    *finalHandle = ScopedHandle(duplicate);
    return true;
  }

  for (size_t index = 1; index < components.size(); ++index) {
    const bool isFinal = index + 1 == components.size();
    const bool wantFileRead = isFinal && kind == L"file" && forRead;
    ScopedHandle handle = wantFileRead
        ? OpenRegularFileForRead(components[index])
        : OpenPathComponent(
            components[index], READ_CONTROL | FILE_READ_ATTRIBUTES);
    if (!handle.valid()) return false;

    FILE_ATTRIBUTE_TAG_INFO tag{};
    if (!GetTagInfo(handle.get(), &tag) ||
        (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      return false;
    }

    const bool isDirectory =
        (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if ((!isFinal && !isDirectory) ||
        (isFinal && ((kind == L"directory") != isDirectory))) {
      return false;
    }

    if (!HandlePathEquals(handle.get(), components[index]) ||
        !HandlePathEquals(handle.get(), root->canonicalPath) &&
            !IsWithin(root->canonicalPath, HandleFinalPath(handle.get())) ||
        !CheckAcl(handle.get(), currentUser)) {
      return false;
    }

    if (isFinal && kind == L"file") {
      FILE_STANDARD_INFO standard{};
      if (!GetFileInformationByHandleEx(
              handle.get(), FileStandardInfo, &standard, sizeof(standard)) ||
          standard.NumberOfLinks != 1 || standard.DeletePending) {
        return false;
      }
    }

    if (isFinal) {
      *finalHandle = std::move(handle);
      return true;
    }
  }
  return false;
}

bool CreatePinnedRoot(napi_env env, napi_callback_info info, napi_value* result) {
  napi_value argv[1];
  size_t argc = 1;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc != 1) return false;

  std::wstring configuredPath;
  if (!ReadUtf8(env, argv[0], &configuredPath)) return false;
  configuredPath = FullPath(configuredPath);
  if (!IsLocalDrivePath(configuredPath) || configuredPath.size() <= 3) return false;

  std::vector<BYTE> userStorage;
  PSID currentUser = nullptr;
  if (!GetCurrentUserSid(&userStorage, &currentUser)) return false;

  ScopedHandle rootHandle = OpenDirectory(configuredPath);
  if (!rootHandle.valid()) return false;

  FILE_ATTRIBUTE_TAG_INFO tag{};
  FILE_ID_INFO identity{};
  if (!GetTagInfo(rootHandle.get(), &tag) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      !CheckAcl(rootHandle.get(), currentUser) ||
      !GetFileId(rootHandle.get(), &identity)) {
    return false;
  }

  const std::wstring canonicalPath = HandleFinalPath(rootHandle.get());
  if (canonicalPath.empty()) return false;

  PinnedRoot* pinned = new (std::nothrow) PinnedRoot();
  if (pinned == nullptr) return false;
  pinned->handle = rootHandle.release();
  pinned->canonicalPath = canonicalPath;
  pinned->identity = identity;

  napi_value token;
  if (napi_create_external(env, pinned, FinalizePinnedRoot, nullptr, &token) != napi_ok) {
    FinalizePinnedRoot(env, pinned, nullptr);
    return false;
  }

  napi_value object;
  napi_value rootPathValue;
  if (napi_create_object(env, &object) != napi_ok ||
      !WriteUtf8(env, canonicalPath, &rootPathValue) ||
      napi_set_named_property(env, object, "token", token) != napi_ok ||
      napi_set_named_property(env, object, "path", rootPathValue) != napi_ok) {
    return false;
  }
  *result = object;
  return true;
}

void ThrowCode(napi_env env, const char* code, const char* message) {
  napi_value messageValue;
  napi_value error;
  napi_value codeValue;
  if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &messageValue) != napi_ok ||
      napi_create_error(env, nullptr, messageValue, &error) != napi_ok ||
      napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &codeValue) != napi_ok) {
    return;
  }
  napi_set_named_property(env, error, "code", codeValue);
  napi_throw(env, error);
}

napi_value CreatePinnedRootCallback(napi_env env, napi_callback_info info) {
  napi_value result;
  if (!CreatePinnedRoot(env, info, &result)) {
    ThrowCode(env, "PATH_SECURITY_NOT_CONFIRMED", "The configured Agent root could not be pinned securely.");
    return nullptr;
  }
  return result;
}

napi_value VerifyPathSecurity(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc != 3) {
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }

  std::wstring target;
  std::wstring kind;
  PinnedRoot* root = GetPinnedRoot(env, argv[1]);
  if (root == nullptr || !ReadUtf8(env, argv[0], &target) ||
      !ReadUtf8(env, argv[2], &kind)) {
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }

  std::vector<BYTE> userStorage;
  PSID currentUser = nullptr;
  const bool hasUser = GetCurrentUserSid(&userStorage, &currentUser);
  ScopedHandle verifiedHandle;
  const bool safe = hasUser &&
      OpenVerifiedTarget(root, target, kind, false, currentUser, &verifiedHandle);

  napi_value result;
  napi_get_boolean(env, safe, &result);
  return result;
}

bool ReadFileBytes(
    PinnedRoot* root,
    const std::wstring& target,
    uint32_t maxBytes,
    std::vector<unsigned char>* output,
    const char** errorCode) {
  *errorCode = "PATH_SECURITY_NOT_CONFIRMED";
  std::vector<BYTE> userStorage;
  PSID currentUser = nullptr;
  if (!GetCurrentUserSid(&userStorage, &currentUser)) return false;

  ScopedHandle fileHandle;
  if (!OpenVerifiedTarget(root, target, L"file", true, currentUser, &fileHandle)) {
    // Diagnose hard-link aliases with a no-follow metadata handle. This
    // preserves fail-closed behavior and never reads content from that handle.
    const std::wstring canonicalTarget = FullPath(target);
    if (IsLocalDrivePath(canonicalTarget) &&
        IsWithin(root->canonicalPath, canonicalTarget) &&
        RootStillPinned(root, currentUser)) {
      ScopedHandle metadataHandle = OpenPathComponent(
          canonicalTarget, READ_CONTROL | FILE_READ_ATTRIBUTES);
      if (metadataHandle.valid()) {
        FILE_ATTRIBUTE_TAG_INFO tag{};
        FILE_STANDARD_INFO standard{};
        const std::wstring finalPath = HandleFinalPath(metadataHandle.get());
        if (GetTagInfo(metadataHandle.get(), &tag) &&
            (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 &&
            (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 &&
            !finalPath.empty() &&
            EqualPath(finalPath, canonicalTarget) &&
            IsWithin(root->canonicalPath, finalPath) &&
            CheckAcl(metadataHandle.get(), currentUser) &&
            GetFileInformationByHandleEx(
                metadataHandle.get(), FileStandardInfo, &standard, sizeof(standard)) &&
            standard.NumberOfLinks > 1) {
          *errorCode = "UNSAFE_EVIDENCE_FILE";
        }
      }
    }
    return false;
  }

  FILE_ID_INFO beforeId{};
  FILE_STANDARD_INFO beforeStandard{};
  FILE_BASIC_INFO beforeBasic{};
  if (!GetFileId(fileHandle.get(), &beforeId) ||
      !GetFileInformationByHandleEx(
          fileHandle.get(), FileStandardInfo, &beforeStandard, sizeof(beforeStandard)) ||
      !GetFileInformationByHandleEx(
          fileHandle.get(), FileBasicInfo, &beforeBasic, sizeof(beforeBasic))) {
    *errorCode = "EVIDENCE_FILE_READ_FAILED";
    return false;
  }
  if (beforeStandard.NumberOfLinks != 1 || beforeStandard.DeletePending) {
    *errorCode = "UNSAFE_EVIDENCE_FILE";
    return false;
  }
  if (beforeStandard.EndOfFile.QuadPart < 0 ||
      static_cast<uint64_t>(beforeStandard.EndOfFile.QuadPart) > maxBytes) {
    *errorCode = "EVIDENCE_FILE_TOO_LARGE";
    return false;
  }

  std::vector<unsigned char> bytes;
  const uint64_t expectedSize = static_cast<uint64_t>(beforeStandard.EndOfFile.QuadPart);
  bytes.reserve(static_cast<size_t>(expectedSize));

  unsigned char chunk[64 * 1024];
  while (true) {
    DWORD bytesRead = 0;
    if (!ReadFile(fileHandle.get(), chunk, sizeof(chunk), &bytesRead, nullptr)) {
      *errorCode = "EVIDENCE_FILE_READ_FAILED";
      return false;
    }
    if (bytesRead == 0) break;
    if (bytes.size() + bytesRead > maxBytes) {
      *errorCode = "EVIDENCE_FILE_TOO_LARGE";
      return false;
    }
    bytes.insert(bytes.end(), chunk, chunk + bytesRead);
  }

  FILE_ID_INFO afterId{};
  FILE_STANDARD_INFO afterStandard{};
  FILE_BASIC_INFO afterBasic{};
  if (!GetFileId(fileHandle.get(), &afterId) ||
      !GetFileInformationByHandleEx(
          fileHandle.get(), FileStandardInfo, &afterStandard, sizeof(afterStandard)) ||
      !GetFileInformationByHandleEx(
          fileHandle.get(), FileBasicInfo, &afterBasic, sizeof(afterBasic))) {
    *errorCode = "EVIDENCE_FILE_READ_FAILED";
    return false;
  }

  const bool stable =
      SameFileId(beforeId, afterId) &&
      beforeStandard.EndOfFile.QuadPart == afterStandard.EndOfFile.QuadPart &&
      beforeStandard.NumberOfLinks == afterStandard.NumberOfLinks &&
      beforeBasic.CreationTime.QuadPart == afterBasic.CreationTime.QuadPart &&
      beforeBasic.LastWriteTime.QuadPart == afterBasic.LastWriteTime.QuadPart &&
      beforeBasic.ChangeTime.QuadPart == afterBasic.ChangeTime.QuadPart;
  if (!stable || bytes.size() != static_cast<size_t>(afterStandard.EndOfFile.QuadPart)) {
    *errorCode = "EVIDENCE_FILE_CHANGED";
    return false;
  }

  // Re-open the pathname after the read and compare file identity. The bytes
  // returned are from fileHandle, the same handle that was security-checked.
  ScopedHandle pathAfter;
  if (!OpenVerifiedTarget(root, target, L"file", false, currentUser, &pathAfter) ||
      !SameFileId(fileHandle.get(), pathAfter.get())) {
    *errorCode = "EVIDENCE_FILE_CHANGED";
    return false;
  }

  *output = std::move(bytes);
  return true;
}

napi_value ReadVerifiedFile(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc != 3) {
    ThrowCode(env, "EVIDENCE_FILE_READ_FAILED", "Invalid native read request.");
    return nullptr;
  }

  std::wstring target;
  PinnedRoot* root = GetPinnedRoot(env, argv[1]);
  uint32_t maxBytes = 0;
  if (root == nullptr || !ReadUtf8(env, argv[0], &target) ||
      napi_get_value_uint32(env, argv[2], &maxBytes) != napi_ok ||
      maxBytes == 0 || maxBytes > 8 * 1024 * 1024) {
    ThrowCode(env, "EVIDENCE_FILE_READ_FAILED", "Invalid native read request.");
    return nullptr;
  }

  std::vector<unsigned char> bytes;
  const char* errorCode = "PATH_SECURITY_NOT_CONFIRMED";
  if (!ReadFileBytes(root, target, maxBytes, &bytes, &errorCode)) {
    ThrowCode(env, errorCode, "The native file snapshot could not be verified and read.");
    return nullptr;
  }

  void* copiedData = nullptr;
  napi_value buffer;
  const void* source = bytes.empty() ? nullptr : bytes.data();
  if (napi_create_buffer_copy(
          env, bytes.size(), source, &copiedData, &buffer) != napi_ok) {
    ThrowCode(env, "EVIDENCE_FILE_READ_FAILED", "The native file buffer could not be created.");
    return nullptr;
  }
  return buffer;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      {"createPinnedRoot", nullptr, CreatePinnedRootCallback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"verifyPathSecurity", nullptr, VerifyPathSecurity, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"readVerifiedFile", nullptr, ReadVerifiedFile, nullptr, nullptr, nullptr,
       napi_default, nullptr}
  };
  napi_define_properties(
      env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
