using System;
using System.IO.Pipes;

namespace Cormia.PA04.BrokerPackageVerification.Fixture;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 2 && args[0] == "--pipe-client")
            {
                return RunPipeClient(args[1]);
            }

            Console.WriteLine("Synthetic Cormia broker package-verification fixture.");
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine("PIPE FIXTURE FAIL: " + exception.GetType().Name + ": " + exception.Message);
            return 1;
        }
    }

    private static int RunPipeClient(string pipeName)
    {
        using var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut);
        client.Connect(15000);
        client.WriteByte(0x5A);
        client.Flush();

        int acknowledgement = client.ReadByte();
        if (acknowledgement != 0xA5)
        {
            throw new InvalidOperationException("The Named Pipe server did not send the expected ACK.");
        }

        return 0;
    }
}
