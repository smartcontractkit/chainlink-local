//! Test-only attacker: an "OffRamp" the CCIP Router never allowed. It signs its own
//! `["external_execution_config", receiver]` PDA, as any program can, and calls the receiver's `ccip_receive`
//! with it, so a receiver that checked only that signer would accept the message. `ccip_hello`'s
//! `allowed_offramp` check is what refuses it.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::Instruction, program::invoke_signed};

declare_id!("BTJS1ZG3N3i8TP617x9LUhWz65Bti8Npuap8XfhRnFgG");

#[program]
pub mod fake_offramp {
    use super::*;

    /// Calls `receiver_program` with `data` (an encoded `ccip_receive`): its own signer PDA and its own id first, as
    /// the real OffRamp does, then the remaining accounts (the receiver's `allowed_offramp` and its own accounts).
    pub fn call_receiver<'info>(ctx: Context<'info, CallReceiver<'info>>, data: Vec<u8>) -> Result<()> {
        let receiver = ctx.accounts.receiver_program.key();
        let (authority, bump) = Pubkey::find_program_address(&[b"external_execution_config", receiver.as_ref()], &crate::ID);
        require_keys_eq!(authority, ctx.accounts.authority.key());
        let mut accounts = vec![AccountMeta::new_readonly(authority, true), AccountMeta::new_readonly(crate::ID, false)];
        accounts.extend(ctx.remaining_accounts.iter().map(|account| AccountMeta {
            pubkey: account.key(),
            is_signer: false,
            is_writable: account.is_writable,
        }));
        let mut infos = vec![ctx.accounts.authority.to_account_info(), ctx.accounts.this_program.to_account_info()];
        infos.extend(ctx.remaining_accounts.iter().cloned());
        infos.push(ctx.accounts.receiver_program.to_account_info());
        invoke_signed(&Instruction { program_id: receiver, accounts, data }, &infos, &[&[b"external_execution_config", receiver.as_ref(), &[bump]]])?;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct CallReceiver<'info> {
    /// CHECK: this program's signer PDA for the receiver, checked in the handler.
    pub authority: UncheckedAccount<'info>,
    /// CHECK: this program, passed to the receiver as the "OffRamp".
    #[account(address = crate::ID)]
    pub this_program: UncheckedAccount<'info>,
    /// CHECK: the receiver to call.
    pub receiver_program: UncheckedAccount<'info>,
}
