using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace Cormia.PA04.BrokerPackageVerification;

internal sealed record PeVersionMetadata(string ProductName, string FileVersion);

/// <summary>
/// Reads ProductName and FileVersion from the PE RT_VERSION resource using the
/// already-open image stream. This deliberately does not reopen the file path.
/// </summary>
internal static class PeVersionResourceReader
{
    private const uint NtSignature = 0x00004550;
    private const ushort Pe32Magic = 0x010B;
    private const ushort Pe32PlusMagic = 0x020B;
    private const uint VsFixedFileInfoSignature = 0xFEEF04BD;
    private const int ImageResourceDirectoryIndex = 2;
    private const int MaximumSections = 96;
    private const int MaximumResourceBytes = 1024 * 1024;
    private const int MaximumResourceEntries = 4096;
    private const int MaximumVersionBlocks = 4096;
    private const int MaximumVersionDepth = 12;

    public static PeVersionMetadata Read(FileStream image)
    {
        ArgumentNullException.ThrowIfNull(image);
        if (!image.CanRead || !image.CanSeek || image.Length < 0x100)
        {
            throw Invalid(
                "BROKER_PE_IMAGE_STREAM_INVALID",
                "The open PE image stream is unreadable, unseekable or truncated.");
        }

        long originalPosition = image.Position;
        try
        {
            using var reader = new BinaryReader(image, Encoding.UTF8, leaveOpen: true);
            uint peOffset = ReadUInt32(reader, 0x3C, image.Length);
            if (peOffset < 0x40 || peOffset > image.Length - 24)
            {
                throw Invalid("BROKER_PE_HEADER_INVALID", "The PE header offset is out of bounds.");
            }

            if (ReadUInt32(reader, peOffset, image.Length) != NtSignature)
            {
                throw Invalid("BROKER_PE_HEADER_INVALID", "The PE signature is invalid.");
            }

            ushort sectionCount = ReadUInt16(reader, peOffset + 6, image.Length);
            ushort optionalHeaderSize = ReadUInt16(reader, peOffset + 20, image.Length);
            if (sectionCount == 0 || sectionCount > MaximumSections || optionalHeaderSize < 96)
            {
                throw Invalid("BROKER_PE_LAYOUT_INVALID", "The PE section count or optional-header size is invalid.");
            }

            long optionalHeaderOffset = checked((long)peOffset + 24);
            long optionalHeaderEnd = checked(optionalHeaderOffset + optionalHeaderSize);
            if (optionalHeaderEnd > image.Length)
            {
                throw Invalid("BROKER_PE_OPTIONAL_HEADER_INVALID", "The PE optional header is truncated.");
            }

            ushort optionalHeaderMagic = ReadUInt16(reader, optionalHeaderOffset, image.Length);
            int dataDirectoryOffset = optionalHeaderMagic switch
            {
                Pe32Magic => 96,
                Pe32PlusMagic => 112,
                _ => throw Invalid("BROKER_PE_OPTIONAL_HEADER_INVALID", "The PE optional-header magic is unsupported.")
            };

            long resourceDirectoryEntry = checked(
                optionalHeaderOffset + dataDirectoryOffset + ImageResourceDirectoryIndex * 8L);
            if (resourceDirectoryEntry + 8 > optionalHeaderEnd)
            {
                throw Invalid("BROKER_PE_RESOURCE_DIRECTORY_MISSING", "The PE resource data-directory entry is absent.");
            }

            uint resourceRva = ReadUInt32(reader, resourceDirectoryEntry, image.Length);
            uint resourceSize = ReadUInt32(reader, resourceDirectoryEntry + 4, image.Length);
            if (resourceRva == 0 || resourceSize < 16 || resourceSize > MaximumResourceBytes)
            {
                throw Invalid("BROKER_PE_VERSION_RESOURCE_INVALID", "The PE resource directory RVA or size is invalid.");
            }

            long sectionTableOffset = optionalHeaderEnd;
            long sectionTableEnd = checked(sectionTableOffset + (long)sectionCount * 40L);
            if (sectionTableEnd > image.Length)
            {
                throw Invalid("BROKER_PE_SECTION_TABLE_INVALID", "The PE section table is truncated.");
            }

            // Map the whole declared resource directory into raw file data,
            // not merely its first IMAGE_RESOURCE_DIRECTORY header.
            long resourceRootOffset = MapRvaToFileOffset(
                reader,
                resourceRva,
                checked((int)resourceSize),
                sectionTableOffset,
                sectionCount,
                image.Length);

            // IMAGE_RESOURCE_DIRECTORY offsets below are relative to the root resource directory.
            uint typeDirectoryOffset = FindSubdirectory(
                reader,
                resourceRootOffset,
                resourceSize,
                parentDirectoryOffset: 0,
                preferredNumericId: 16,
                allowFirstSubdirectoryFallback: false);

            uint nameDirectoryOffset = FindSubdirectory(
                reader,
                resourceRootOffset,
                resourceSize,
                checked((long)typeDirectoryOffset),
                preferredNumericId: 1,
                allowFirstSubdirectoryFallback: true);

            // The language directory is the leaf level: its entries point
            // directly to IMAGE_RESOURCE_DATA_ENTRY records, not subdirectories.
            uint dataEntryRelativeOffset = FindLeafDataEntry(
                reader,
                resourceRootOffset,
                resourceSize,
                checked((long)nameDirectoryOffset),
                preferredLanguageId: 0x0409);

            long dataEntryOffset = checked(resourceRootOffset + dataEntryRelativeOffset);
            uint versionDataRva = ReadUInt32(reader, dataEntryOffset, image.Length);
            uint versionDataSize = ReadUInt32(reader, dataEntryOffset + 4, image.Length);
            if (versionDataSize < 6 || versionDataSize > MaximumResourceBytes)
            {
                throw Invalid("BROKER_PE_VERSION_DATA_INVALID", "The version resource size is invalid.");
            }

            long versionDataOffset = MapRvaToFileOffset(
                reader,
                versionDataRva,
                checked((int)versionDataSize),
                sectionTableOffset,
                sectionCount,
                image.Length);

            byte[] resourceBytes = ReadBytes(
                reader,
                versionDataOffset,
                checked((int)versionDataSize),
                image.Length);

            return ParseVersionResource(resourceBytes);
        }
        catch (BrokerPackageVerificationException)
        {
            throw;
        }
        catch (Exception exception) when (
            exception is IOException ||
            exception is OverflowException ||
            exception is ArgumentException ||
            exception is IndexOutOfRangeException)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PE_VERSION_RESOURCE_MALFORMED",
                "The version resource could not be read safely from the retained image handle.");
        }
        finally
        {
            image.Position = originalPosition;
        }
    }

    private static PeVersionMetadata ParseVersionResource(byte[] bytes)
    {
        int blockCount = 0;
        VersionBlock root = ParseBlock(bytes, 0, bytes.Length, depth: 0, ref blockCount);
        if (!string.Equals(root.Key, "VS_VERSION_INFO", StringComparison.Ordinal) ||
            root.ValueLengthBytes < 52)
        {
            throw Invalid("BROKER_PE_VERSION_ROOT_INVALID", "The version resource root block is invalid.");
        }

        uint signature = ReadUInt32(bytes, root.ValueOffset);
        if (signature != VsFixedFileInfoSignature)
        {
            throw Invalid("BROKER_PE_FIXED_FILE_INFO_INVALID", "The VS_FIXEDFILEINFO signature is invalid.");
        }

        uint fileVersionMs = ReadUInt32(bytes, root.ValueOffset + 8);
        uint fileVersionLs = ReadUInt32(bytes, root.ValueOffset + 12);
        string fixedFileVersion = string.Join(
            ".",
            (fileVersionMs >> 16).ToString(CultureInfo.InvariantCulture),
            (fileVersionMs & 0xFFFF).ToString(CultureInfo.InvariantCulture),
            (fileVersionLs >> 16).ToString(CultureInfo.InvariantCulture),
            (fileVersionLs & 0xFFFF).ToString(CultureInfo.InvariantCulture));

        string? productName = FindStringValue(root, "ProductName");
        string? fileVersion = FindStringValue(root, "FileVersion");

        if (string.IsNullOrWhiteSpace(productName))
        {
            throw Invalid(
                "BROKER_PE_PRODUCT_NAME_MISSING",
                "The open PE version resource contains no ProductName.");
        }

        if (string.IsNullOrWhiteSpace(fileVersion))
        {
            fileVersion = fixedFileVersion;
        }

        return new PeVersionMetadata(productName, fileVersion);
    }

    private static string? FindStringValue(VersionBlock block, string wantedKey)
    {
        if (block.Type == 1 &&
            string.Equals(block.Key, wantedKey, StringComparison.Ordinal) &&
            block.ValueLengthBytes > 0)
        {
            string value = Encoding.Unicode
                .GetString(block.ResourceBytes, block.ValueOffset, block.ValueLengthBytes)
                .TrimEnd('\0');

            if (!string.IsNullOrWhiteSpace(value))
            {
                return value;
            }
        }

        foreach (VersionBlock child in block.Children)
        {
            string? found = FindStringValue(child, wantedKey);
            if (!string.IsNullOrWhiteSpace(found))
            {
                return found;
            }
        }

        return null;
    }

    private sealed record VersionBlock(
        byte[] ResourceBytes,
        string Key,
        ushort Type,
        int ValueOffset,
        int ValueLengthBytes,
        IReadOnlyList<VersionBlock> Children);

    private static VersionBlock ParseBlock(
        byte[] bytes,
        int start,
        int parentEnd,
        int depth,
        ref int blockCount)
    {
        blockCount++;
        if (blockCount > MaximumVersionBlocks ||
            depth > MaximumVersionDepth ||
            start < 0 ||
            start > parentEnd - 6)
        {
            throw Invalid(
                "BROKER_PE_VERSION_BLOCK_LIMIT",
                "The version resource block count/depth/layout is invalid.");
        }

        int blockLength = ReadUInt16(bytes, start);
        ushort valueLength = ReadUInt16(bytes, start + 2);
        ushort type = ReadUInt16(bytes, start + 4);
        int blockEnd = checked(start + blockLength);
        if (blockLength < 6 || blockEnd > parentEnd)
        {
            throw Invalid(
                "BROKER_PE_VERSION_BLOCK_LENGTH_INVALID",
                "A version resource block exceeds its parent.");
        }

        int keyStart = start + 6;
        int keyEnd = FindUtf16Terminator(bytes, keyStart, blockEnd);
        string key = Encoding.Unicode.GetString(bytes, keyStart, keyEnd - keyStart);
        int valueOffset = Align4(keyEnd + 2);
        int valueLengthBytes = type == 1
            ? checked(valueLength * 2)
            : valueLength;

        if (valueOffset > blockEnd || valueLengthBytes > blockEnd - valueOffset)
        {
            throw Invalid(
                "BROKER_PE_VERSION_VALUE_INVALID",
                "A version resource value exceeds its block.");
        }

        int childOffset = Align4(valueOffset + valueLengthBytes);
        var children = new List<VersionBlock>();
        while (childOffset + 6 <= blockEnd)
        {
            ushort childLength = ReadUInt16(bytes, childOffset);
            if (childLength == 0)
            {
                break;
            }

            VersionBlock child = ParseBlock(
                bytes,
                childOffset,
                blockEnd,
                depth + 1,
                ref blockCount);
            children.Add(child);

            int next = Align4(checked(childOffset + childLength));
            if (next <= childOffset)
            {
                throw Invalid("BROKER_PE_VERSION_CHILD_INVALID", "A version resource child did not advance.");
            }

            childOffset = next;
        }

        return new VersionBlock(
            bytes,
            key,
            type,
            valueOffset,
            valueLengthBytes,
            children);
    }

    private static int FindUtf16Terminator(byte[] bytes, int start, int limit)
    {
        for (int position = start; position + 1 < limit; position += 2)
        {
            if (bytes[position] == 0 && bytes[position + 1] == 0)
            {
                return position;
            }
        }

        throw Invalid("BROKER_PE_VERSION_KEY_UNTERMINATED", "A version resource block key is not terminated.");
    }

    private static uint FindSubdirectory(
        BinaryReader reader,
        long resourceRootOffset,
        uint resourceSize,
        long parentDirectoryOffset,
        ushort preferredNumericId,
        bool allowFirstSubdirectoryFallback)
    {
        int entryCount = ReadResourceEntryCount(
            reader,
            resourceRootOffset,
            resourceSize,
            parentDirectoryOffset);

        uint? firstSubdirectory = null;
        for (int index = 0; index < entryCount; index++)
        {
            long entryOffset = checked(resourceRootOffset + parentDirectoryOffset + 16L + index * 8L);
            uint name = ReadUInt32(reader, entryOffset, reader.BaseStream.Length);
            uint target = ReadUInt32(reader, entryOffset + 4, reader.BaseStream.Length);

            bool isNumericId = (name & 0x80000000) == 0;
            ushort id = (ushort)(name & 0xFFFF);
            bool isSubdirectory = (target & 0x80000000) != 0;
            uint childOffset = target & 0x7FFFFFFF;
            if (!isSubdirectory)
            {
                continue;
            }

            if (isNumericId && id == preferredNumericId)
            {
                ValidateResourceRelativeRange(childOffset, 16, resourceSize);
                return childOffset;
            }

            if (allowFirstSubdirectoryFallback && firstSubdirectory is null)
            {
                firstSubdirectory = childOffset;
            }
        }

        if (allowFirstSubdirectoryFallback && firstSubdirectory.HasValue)
        {
            ValidateResourceRelativeRange(firstSubdirectory.Value, 16, resourceSize);
            return firstSubdirectory.Value;
        }

        throw Invalid(
            "BROKER_PE_VERSION_RESOURCE_DIRECTORY_MISSING",
            "The required version resource type/name/language directory entry is missing.");
    }

    private static uint FindLeafDataEntry(
        BinaryReader reader,
        long resourceRootOffset,
        uint resourceSize,
        long parentDirectoryOffset,
        ushort preferredLanguageId)
    {
        int entryCount = ReadResourceEntryCount(
            reader,
            resourceRootOffset,
            resourceSize,
            parentDirectoryOffset);

        uint? firstDataEntry = null;
        for (int index = 0; index < entryCount; index++)
        {
            long entryOffset = checked(resourceRootOffset + parentDirectoryOffset + 16L + index * 8L);
            uint name = ReadUInt32(reader, entryOffset, reader.BaseStream.Length);
            uint target = ReadUInt32(reader, entryOffset + 4, reader.BaseStream.Length);

            // At the language level OffsetToData is a leaf IMAGE_RESOURCE_DATA_ENTRY.
            // Unlike type/name entries, it is not marked with the high-bit subdirectory flag.
            if ((target & 0x80000000) != 0)
            {
                continue;
            }

            uint dataOffset = target & 0x7FFFFFFF;
            ValidateResourceRelativeRange(dataOffset, 16, resourceSize);

            bool isNumericLanguageId = (name & 0x80000000) == 0;
            if (isNumericLanguageId && (ushort)(name & 0xFFFF) == preferredLanguageId)
            {
                return dataOffset;
            }

            firstDataEntry ??= dataOffset;
        }

        if (firstDataEntry.HasValue)
        {
            return firstDataEntry.Value;
        }

        throw Invalid("BROKER_PE_VERSION_DATA_ENTRY_MISSING", "The version resource has no language data entry.");
    }

    private static int ReadResourceEntryCount(
        BinaryReader reader,
        long resourceRootOffset,
        uint resourceSize,
        long directoryOffset)
    {
        if (directoryOffset < 0 || directoryOffset > uint.MaxValue)
        {
            throw Invalid("BROKER_PE_RESOURCE_OFFSET_INVALID", "A resource directory offset is invalid.");
        }

        ValidateResourceRelativeRange(checked((uint)directoryOffset), 16, resourceSize);
        long headerOffset = checked(resourceRootOffset + directoryOffset);
        ushort named = ReadUInt16(reader, headerOffset + 12, reader.BaseStream.Length);
        ushort ids = ReadUInt16(reader, headerOffset + 14, reader.BaseStream.Length);
        int count = checked(named + ids);
        if (count == 0 || count > MaximumResourceEntries)
        {
            throw Invalid(
                "BROKER_PE_RESOURCE_ENTRY_COUNT_INVALID",
                "A PE resource directory has an invalid entry count.");
        }

        ValidateResourceRelativeRange(
            checked((uint)directoryOffset + 16u),
            checked(count * 8),
            resourceSize);
        return count;
    }

    private static void ValidateResourceRelativeRange(uint offset, int bytes, uint resourceSize)
    {
        if (offset > resourceSize ||
            bytes < 0 ||
            (ulong)offset + (uint)bytes > resourceSize)
        {
            throw Invalid("BROKER_PE_RESOURCE_OFFSET_INVALID", "A PE resource-relative offset is out of bounds.");
        }
    }

    private static long MapRvaToFileOffset(
        BinaryReader reader,
        uint rva,
        int bytes,
        long sectionTableOffset,
        ushort sectionCount,
        long fileLength)
    {
        for (int index = 0; index < sectionCount; index++)
        {
            long sectionOffset = checked(sectionTableOffset + index * 40L);
            uint virtualAddress = ReadUInt32(reader, sectionOffset + 12, fileLength);
            uint rawSize = ReadUInt32(reader, sectionOffset + 16, fileLength);
            uint rawPointer = ReadUInt32(reader, sectionOffset + 20, fileLength);

            if (rva < virtualAddress)
            {
                continue;
            }

            ulong delta = (ulong)rva - virtualAddress;
            if (delta + (uint)bytes > rawSize)
            {
                continue;
            }

            ulong fileOffset = (ulong)rawPointer + delta;
            if (fileOffset + (uint)bytes > (ulong)fileLength)
            {
                break;
            }

            return checked((long)fileOffset);
        }

        throw Invalid("BROKER_PE_RVA_UNMAPPED", "A PE resource RVA could not be mapped to raw file data.");
    }

    private static byte[] ReadBytes(BinaryReader reader, long offset, int count, long fileLength)
    {
        if (count < 0 ||
            count > MaximumResourceBytes ||
            offset < 0 ||
            offset > fileLength - count)
        {
            throw Invalid("BROKER_PE_READ_RANGE_INVALID", "A PE resource read range is outside the open image.");
        }

        reader.BaseStream.Position = offset;
        byte[] bytes = reader.ReadBytes(count);
        if (bytes.Length != count)
        {
            throw Invalid("BROKER_PE_READ_TRUNCATED", "A PE resource read was truncated.");
        }

        return bytes;
    }

    private static ushort ReadUInt16(BinaryReader reader, long offset, long fileLength)
    {
        byte[] bytes = ReadBytes(reader, offset, sizeof(ushort), fileLength);
        return BitConverter.ToUInt16(bytes, 0);
    }

    private static uint ReadUInt32(BinaryReader reader, long offset, long fileLength)
    {
        byte[] bytes = ReadBytes(reader, offset, sizeof(uint), fileLength);
        return BitConverter.ToUInt32(bytes, 0);
    }

    private static ushort ReadUInt16(byte[] bytes, int offset)
    {
        if (offset < 0 || offset > bytes.Length - sizeof(ushort))
        {
            throw Invalid("BROKER_PE_VERSION_BLOCK_TRUNCATED", "A version block field is truncated.");
        }

        return BitConverter.ToUInt16(bytes, offset);
    }

    private static uint ReadUInt32(byte[] bytes, int offset)
    {
        if (offset < 0 || offset > bytes.Length - sizeof(uint))
        {
            throw Invalid("BROKER_PE_VERSION_BLOCK_TRUNCATED", "A version block field is truncated.");
        }

        return BitConverter.ToUInt32(bytes, offset);
    }

    private static int Align4(int value)
    {
        return checked((value + 3) & ~3);
    }

    private static BrokerPackageVerificationException Invalid(string code, string message)
    {
        return new BrokerPackageVerificationException(code, message);
    }
}
