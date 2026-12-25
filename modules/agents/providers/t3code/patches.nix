let
  shared = [
    ../../../../files/agents/patches/t3code-pi-goal-tasks.patch
    ../../../../files/agents/patches/t3code-pi-queue-messages.patch
    ../../../../files/agents/patches/t3code-pi-context.patch
    ../../../../files/agents/patches/t3code-activity-core.patch
    ../../../../files/agents/patches/t3code-progress-shared.patch
    ../../../../files/agents/patches/t3code-draft-attachments-shared.patch
  ];
in
{
  desktop = shared ++ [
    ../../../../files/agents/patches/t3code-desktop-name.patch
    ../../../../files/agents/patches/t3code-nix-service.patch
    ../../../../files/agents/patches/t3code-side-chat-notifications.patch
    ../../../../files/agents/patches/t3code-auth-qr.patch
    ../../../../files/agents/patches/t3code-turn-activity.patch
    ../../../../files/agents/patches/t3code-pi-composer.patch
    ../../../../files/agents/patches/t3code-desktop-math-tests.patch
    ../../../../files/agents/patches/t3code-progress-desktop.patch
    ../../../../files/agents/patches/t3code-draft-attachments-desktop.patch
  ];
  android = shared ++ [
    ../../../../files/agents/patches/t3code-mobile-goal.patch
    ../../../../files/agents/patches/t3code-mobile-queue.patch
    ../../../../files/agents/patches/t3code-mobile-activity.patch
    ../../../../files/agents/patches/t3code-mobile-math.patch
    ../../../../files/agents/patches/t3code-mobile-maple.patch
    ../../../../files/agents/patches/t3code-mobile-context.patch
    ../../../../files/agents/patches/t3code-mobile-notification.patch
    ../../../../files/agents/patches/t3code-mobile-backup.patch
    ./android/ota/mobile.patch
    ../../../../files/agents/patches/t3code-mobile-apk-client.patch
    ../../../../files/agents/patches/t3code-progress-mobile.patch
    ../../../../files/agents/patches/t3code-draft-attachments-mobile.patch
  ];
}
