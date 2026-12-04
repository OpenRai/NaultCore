import { Component, ElementRef, OnInit, ViewChild, inject, ChangeDetectionStrategy } from '@angular/core';
import {WalletService} from '../../services/wallet.service';
import {NotificationService} from '../../services/notification.service';
import {LedgerService, LedgerStatus} from '../../services/ledger.service';
import {AppSettingsService} from '../../services/app-settings.service';
import {WorkPoolService} from '../../services/work-pool.service';
import { TestIds } from '../../testing/test-ids';

@Component({
  standalone: false,
  selector: 'app-wallet-widget',
  templateUrl: './wallet-widget.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./wallet-widget.component.css']
})
export class WalletWidgetComponent implements OnInit {
  walletService = inject(WalletService);
  private notificationService = inject(NotificationService);
  ledgerService = inject(LedgerService);
  settings = inject(AppSettingsService);
  private workPool = inject(WorkPoolService);

  readonly testIds = TestIds;
  ledgerStatus = {
    status: 'not-connected',
    statusText: '',
  };
  powAlert = false;

  unlockPassword = '';

  modal: any = null;
  mayAttemptUnlock = true;
  incorrectPassword = false;
  passkeyUnlockInProgress = false;
  passkeyFallbackVisible = false;
  passwordOnly = false;
  private unlockOpener: HTMLElement | null = null;
  private passkeyAbortController: AbortController|null = null;
  timeoutIdAllowingUnlock: any = null;

  @ViewChild('passwordInput') passwordInput: ElementRef;

  ngOnInit() {
    const UIkit = (window as any).UIkit;
    const modal = UIkit.modal(document.getElementById('unlock-wallet-modal'));
    UIkit.util.on('#unlock-wallet-modal', 'shown', () => {
      this.passwordInput?.nativeElement.focus();
    });
    UIkit.util.on('#unlock-wallet-modal', 'hidden', () => {
      this.onModalHidden();
    });
    this.modal = modal;

    this.ledgerService.ledgerStatus$.subscribe((ledgerStatus) => {
      this.ledgerStatus = ledgerStatus;
    });

    // Detect if the shared PoW pool is taking too long and alert
    this.workPool.state$.subscribe(state => {
      this.powAlert = state.activeElapsedMs >= this.workPool.slowWorkLimitMs;
    });

    this.walletService.unlockModalRequested$.subscribe(async wasRequested => {
      if (wasRequested) {
        this.showModal(typeof wasRequested === 'object' && wasRequested.passwordOnly);
      }
    });
  }

  showModal(passwordOnly = false) {
    const opener = document.activeElement;
    if (opener instanceof HTMLElement && !opener.closest('#unlock-wallet-modal')) {
      this.unlockOpener = opener;
    }
    // A second ordinary request must not weaken an active password-only prompt.
    this.passwordOnly = passwordOnly || (this.passwordOnly && this.walletService.isLocked());
    this.passkeyAbortController?.abort();
    this.passkeyAbortController = null;
    this.passkeyUnlockInProgress = false;
    this.unlockPassword = '';
    this.passkeyFallbackVisible = this.passwordOnly || !this.walletService.canUsePasskeyUnlock;
    this.incorrectPassword = false;
    this.mayAttemptUnlock = true;
    this.modal.show();
    if (!this.passwordOnly && this.walletService.canUsePasskeyUnlock) {
      void this.unlockWithPasskey();
    }
  }

  onModalHidden() {
    this.passkeyAbortController?.abort();
    this.passkeyAbortController = null;
    this.passkeyUnlockInProgress = false;
    this.passkeyFallbackVisible = false;
    this.passwordOnly = false;
    this.unlockPassword = '';
    this.walletService.cancelWalletUnlockRequest();
    if (this.unlockOpener?.isConnected) this.unlockOpener.focus();
    this.unlockOpener = null;
  }

  keepUnlockFocus(event: KeyboardEvent): void {
    if (event.key !== 'Tab' || event.defaultPrevented) return;
    const modal = event.currentTarget as HTMLElement;
    const controls = Array.from(modal.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'))
      .filter(control => control.getClientRects().length > 0);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement === modal)) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  async lockWallet() {
    if (this.walletService.isLedgerWallet()) {
      return; // No need to lock a ledger wallet, no password saved
    }
    if (!this.walletService.hasPasswordProtectedWallet()) {
      return this.notificationService.sendWarning(`You must set a password on your wallet - it is currently blank!`);
    }
    const locked = await this.walletService.lockWallet();
    if (locked) {
      this.notificationService.sendSuccess(`Wallet locked`, { identifier: 'wallet-locked' });
    } else {
      this.notificationService.sendError(`Unable to lock wallet`, { identifier: 'wallet-lock-failed' });
    }
  }

  async reloadLedger() {
    this.notificationService.sendInfo(`Checking Ledger Status...`, { identifier: 'ledger-status', length: 0 });
    try {
      await this.ledgerService.loadLedger();
      this.notificationService.removeNotification('ledger-status');
      if (this.ledgerStatus.status === LedgerStatus.READY) {
        this.notificationService.sendSuccess(`Successfully connected to Ledger device`);
      }
    } catch (err) {
      console.log(`Got error when loading ledger! `, err);
      this.notificationService.removeNotification('ledger-status');
      // this.notificationService.sendError(`Unable to load Ledger Device: ${err.message}`);
    }
  }

  allowUnlock(params: any) {
    this.mayAttemptUnlock = true;
    this.timeoutIdAllowingUnlock = null;
    this.unlockPassword = '';

    if (params.focusInputElement === true) {
      setTimeout(() => { this.passwordInput?.nativeElement.focus(); }, 10);
    }
  }

  async unlockWallet() {
    if (this.mayAttemptUnlock === false) {
      return;
    }

    this.incorrectPassword = false;
    this.mayAttemptUnlock = false;

    if (this.timeoutIdAllowingUnlock !== null) {
      clearTimeout(this.timeoutIdAllowingUnlock);
    }

    this.timeoutIdAllowingUnlock = setTimeout(
      () => {
        this.allowUnlock({ focusInputElement: true });
      },
      500
    );

    const unlocked = await this.walletService.unlockWallet(this.unlockPassword);

    if (unlocked) {
      this.notificationService.sendSuccess(`Wallet unlocked`, { identifier: 'wallet-unlocked' });
      this.modal.hide();
      if (this.unlockPassword.length < 6) {

        this.notificationService.sendWarning(`You are using an insecure password and encouraged to change it from settings > manage wallet`);
      }

      if (this.timeoutIdAllowingUnlock !== null) {
        clearTimeout(this.timeoutIdAllowingUnlock);
        this.timeoutIdAllowingUnlock = null;
      }

      this.allowUnlock({ focusInputElement: false });
    } else {
      this.incorrectPassword = true;
      this.notificationService.sendError(`Incorrect password, please try again!`, { identifier: 'wrong-password' });
    }
  }

  async unlockWithPasskey() {
    if (this.passwordOnly || this.passkeyUnlockInProgress || !this.walletService.canUsePasskeyUnlock) return;
    this.passkeyAbortController?.abort();
    const abortController = new AbortController();
    this.passkeyAbortController = abortController;
    this.passkeyUnlockInProgress = true;
    this.passkeyFallbackVisible = false;
    let unlocked = false;
    try {
      unlocked = await this.walletService.unlockWalletWithPasskey(abortController.signal);
    } catch {
      unlocked = false;
    } finally {
      if (this.passkeyAbortController === abortController) {
        this.passkeyUnlockInProgress = false;
        this.passkeyAbortController = null;
      }
    }
    if (abortController.signal.aborted) return;
    if (unlocked) {
      this.notificationService.sendSuccess(`Wallet unlocked`, { identifier: 'wallet-unlocked' });
      this.modal.hide();
      return;
    }
    this.passkeyFallbackVisible = true;
    this.mayAttemptUnlock = true;
  }

  cancelPow() {
    if (this.workPool.cancelAllWork()) {
      this.notificationService.sendInfo(`Proof of Work generation cancelled by the user`);
    }
  }

}
